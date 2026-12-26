"""Monthly fixed upstream costs, valued in CNY at configurable reference rates."""
from calendar import monthrange
import json
import re
from datetime import date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

from fastapi import HTTPException


# One statement gives account history and pricing a consistent PostgreSQL snapshot.
# A microsecond is one PostgreSQL timestamp tick. The exact boundary belongs to the new month.
SNAPSHOT = """
WITH period AS (
    SELECT $1::date::timestamp AT TIME ZONE 'Asia/Tokyo' AS start_at,
           ($1::date + interval '1 month') AT TIME ZONE 'Asia/Tokyo' AS end_at,
           statement_timestamp() AS report_at
), cutoff AS (
    SELECT least(report_at,end_at - interval '1 microsecond') AS instant,
           start_at, end_at,
           start_at <= report_at AS has_started FROM period
), overlapping AS (
    SELECT h.account_id AS id, h.started_at, h.name, h.plan,
           h.started_at <= cutoff.instant AND (h.ended_at IS NULL OR h.ended_at > cutoff.instant)
               AS active_at_cutoff,
           tstzrange(greatest(h.started_at,cutoff.start_at),
                     least(coalesce(h.ended_at,cutoff.end_at),cutoff.end_at)) AS active_period
    FROM public.synthos_profit_account_history h CROSS JOIN cutoff
    WHERE cutoff.has_started AND h.started_at < cutoff.end_at
          AND coalesce(h.ended_at,cutoff.end_at) > greatest(cutoff.start_at,h.started_at)
), latest AS (
    SELECT DISTINCT ON (id) id, name, plan, active_at_cutoff
    FROM overlapping ORDER BY id,started_at DESC
), merged AS (
    SELECT id, range_agg(active_period) AS periods FROM overlapping GROUP BY id
), durations AS (
    SELECT id, sum(extract(epoch FROM upper(p.period) - lower(p.period))) AS active_seconds
    FROM merged CROSS JOIN LATERAL unnest(merged.periods) AS p(period)
    GROUP BY id
)
SELECT c.started_at AS history_from,
       cutoff.has_started AND c.started_at <= cutoff.start_at AS history_complete,
       extract(epoch FROM cutoff.end_at - cutoff.start_at) AS month_seconds,
       (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM (
           SELECT latest.*, durations.active_seconds FROM latest JOIN durations USING (id)
       ) a) AS accounts,
       (SELECT jsonb_agg(to_jsonb(rule)) FROM (
           SELECT DISTINCT ON (kind,target) kind,target,currency,amount,
                  effective_month = date '0001-01-01' AS is_default
           FROM public.synthos_profit_cost_settings WHERE effective_month <= $1
           ORDER BY kind,target,effective_month DESC
       ) rule) AS settings
FROM public.synthos_profit_coverage c CROSS JOIN cutoff WHERE c.singleton
"""


def _currency(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z]{3}", value.strip(), re.ASCII):
        raise HTTPException(400, "币种须使用三位英文字母")
    return value.strip().upper()


def _number(value, places):
    if isinstance(value, bool) or not isinstance(value, (str, int, float, Decimal)):
        raise HTTPException(400, "请输入有效金额或汇率")
    raw = str(value).strip()
    if len(raw) > 48:
        raise HTTPException(400, "金额或汇率超出范围")
    try:
        amount = Decimal(raw)
        if (not amount.is_finite() or amount < 0 or amount >= 10**12
                or amount != amount.quantize(Decimal(1).scaleb(-places))):
            raise ValueError
    except (InvalidOperation, ValueError):
        raise HTTPException(400, f"请输入非负数，最多 {places} 位小数") from None
    return amount


async def save_costs(db, month: date, changes):
    if not isinstance(changes, dict) or not isinstance(changes.get("kind"), str):
        raise HTTPException(400, "请选择要修改的成本或汇率")
    kind = changes["kind"]
    keys = {"rate": {"currency", "rate"}, "type": {"plan", "currency", "amount"},
            "account": {"id", "currency", "amount"}}
    if kind not in keys or set(changes) != keys[kind] | {"kind"}:
        raise HTTPException(400, "成本或汇率设置字段无效")
    currency = _currency(changes["currency"])
    month = month.replace(day=1)
    if kind == "rate":
        target, currency = currency, "CNY"
        amount = _number(changes["rate"], 8)
        if target == "CNY" or amount == 0:
            raise HTTPException(400, "人民币汇率固定为 1，其余币种请填写正汇率")
    else:
        amount = _number(changes["amount"], 2)
        if kind == "type":
            plan = changes["plan"]
            if not isinstance(plan, str) or not re.fullmatch(
                    r"[a-z0-9][a-z0-9._ /-]{0,127}", plan.strip().lower(), re.ASCII):
                raise HTTPException(400, "订阅类型无效")
            target = plan.strip().lower()
        else:
            account_id = changes["id"]
            if isinstance(account_id, bool) or not isinstance(account_id, (int, str)):
                raise HTTPException(400, "上游账号编号无效")
            target = str(account_id)
            if not re.fullmatch(r"[1-9][0-9]{0,18}", target) or int(target) > 2**63 - 1:
                raise HTTPException(400, "上游账号编号无效")
            if not await db.fetchval("""
                SELECT EXISTS(SELECT 1 FROM public.synthos_profit_account_history WHERE account_id=$1)
            """, int(target)):
                raise HTTPException(400, "未找到上游订阅账号")
    await db.execute("""
        INSERT INTO public.synthos_profit_cost_settings(kind,target,effective_month,currency,amount)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (kind,target,effective_month) DO UPDATE
        SET currency=excluded.currency, amount=excluded.amount
    """, kind, target, month, currency, amount)


async def costs(db, month: date):
    row = await db.fetchrow(SNAPSHOT, month.replace(day=1))
    accounts = json.loads(row["accounts"] or "[]", parse_float=Decimal)
    settings = json.loads(row["settings"] or "[]", parse_float=Decimal)
    month_seconds = row["month_seconds"]
    month_days = monthrange(month.year, month.month)[1]
    rates = {"CNY": Decimal(1)}
    rate_sources = {"CNY": "fixed"}
    type_costs = {}
    account_costs = {}
    default_plans = set()
    for rule in settings:
        target, amount = rule["target"], Decimal(rule["amount"])
        if rule["kind"] == "rate":
            rates[target] = amount
            rate_sources[target] = "default" if rule["is_default"] else "configured"
        else:
            settings_by_target = type_costs if rule["kind"] == "type" else account_costs
            settings_by_target[target] = {"currency": rule["currency"], "amount": amount}
            if rule["is_default"] and rule["kind"] == "type":
                default_plans.add(target)

    total = Decimal(0)
    complete = row["history_complete"]
    for account in accounts:
        active_seconds = account.pop("active_seconds")
        active_days = (active_seconds * month_days / month_seconds).quantize(Decimal(".1"), rounding=ROUND_HALF_UP)
        account.update(active_days=float(active_days), month_days=month_days)
        target, plan = str(account["id"]), account["plan"]
        price = account_costs.get(target) or type_costs.get(plan)
        source = "account" if target in account_costs else "type"
        if source == "type" and plan in default_plans:
            source = "default"
        if price is None:
            account.update(currency=None, amount=None, cny=None, full_month_cny=None, source=None)
            complete = False
            continue
        currency, amount = price["currency"], price["amount"]
        rate = rates.get(currency)
        full_month_cny = None
        if amount == 0:
            full_month_cny = Decimal(0)
        elif rate is not None:
            full_month_cny = amount * rate
        cny = None
        if full_month_cny is None:
            complete = False
        else:
            cny = (full_month_cny * active_seconds / month_seconds).quantize(Decimal(".01"), rounding=ROUND_HALF_UP)
            total += cny
            full_month_cny = full_month_cny.quantize(Decimal(".01"), rounding=ROUND_HALF_UP)
        account.update(currency=currency, amount=float(amount), cny=None if cny is None else float(cny),
                       full_month_cny=None if full_month_cny is None else float(full_month_cny), source=source)

    for price in list(type_costs.values()) + list(account_costs.values()):
        price["amount"] = float(price["amount"])
    return {"accounts": accounts, "cost_cny": float(total), "complete": complete,
            "history_complete": row["history_complete"], "history_from": row["history_from"].isoformat(),
            "rates": {k: float(v) for k, v in rates.items()}, "rate_sources": rate_sources,
            "type_costs": type_costs, "account_costs": account_costs}
