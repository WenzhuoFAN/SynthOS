"""Admin-only cash journal. Grants and native orders remain the owners of their amounts."""
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP
import re
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, field_validator

from pricing import cash_amount

router = APIRouter(prefix="/internal/synthos/admin/requests/profit/ledger")
TOKYO = ZoneInfo("Asia/Tokyo")
REQUEST_KEY = re.compile(r"request:([1-9][0-9]{0,18}):(income|refund)")
MANUAL_KEY = re.compile(r"manual:[a-f0-9-]{36}")


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Dated(Change):
    occurred_at: datetime
    day_only: StrictBool = False

    @field_validator("occurred_at", mode="before")
    @classmethod
    def iso_date(cls, value):
        if not isinstance(value, str) or not re.match(r"^\d{4}-\d{2}-\d{2}T", value):
            raise ValueError("请使用包含时区的 ISO 日期时间")
        return value


class Create(Dated):
    action: Literal["create"]
    client_id: UUID
    kind: Literal["income", "expense"]
    title: StrictStr = Field(min_length=1, max_length=80)
    currency: Literal["CNY", "JPY"] = "CNY"
    amount_cny: StrictStr | None = None
    amount: StrictStr | None = None
    account_id: StrictInt | None = Field(default=None, gt=0, lt=2**63)


class Existing(Change):
    key: StrictStr = Field(max_length=64)
    version: StrictInt = Field(ge=0, lt=2**31)


class Redate(Existing, Dated):
    action: Literal["date"]


class Void(Existing):
    action: Literal["void"]


def validate_time(occurred_at: datetime, day_only: bool = False) -> datetime:
    if not isinstance(occurred_at, datetime) or occurred_at.utcoffset() is None:
        raise HTTPException(400, "收支时间必须包含时区")
    try:
        at = occurred_at.astimezone(TOKYO)
    except (OverflowError, ValueError):
        raise HTTPException(400, "收支时间超出范围") from None
    if day_only:
        at = at.replace(hour=0, minute=0, second=0, microsecond=0)
    if at > datetime.now(TOKYO):
        raise HTTPException(400, "收支时间不能晚于当前时间")
    return at


def check_revision(row, version):
    if version is not None and version != (row["version"] if row else 0):
        raise HTTPException(409, "此笔流水已变更，请刷新后再核对")


def same_time(row, at, day_only):
    return row and row["occurred_at"] == at and row["day_only"] == day_only


async def set_receipt_time(db, request_id, kind, occurred_at, actor, *,
                           only_if_missing=False, day_only=False, version=None):
    """Serialize both sides of one payment with approval/reconciliation in the caller's transaction."""
    if not db.is_in_transaction():
        raise RuntimeError("Cash dates must be written in the caller's transaction")
    if kind not in ("income", "refund") or not 0 < request_id < 2**63:
        raise HTTPException(400, "收款记录无效")
    if occurred_at is None and kind != "refund":
        return
    at = validate_time(occurred_at, day_only) if occurred_at is not None else None
    locked = await db.fetchval("""
        SELECT id FROM public.synthos_requests WHERE id=$1 AND kind='purchase' FOR UPDATE
    """, request_id)
    if not locked:
        raise HTTPException(404, "未找到收款记录")
    if version is not None:
        # Edits from the ledger only annotate an existing, visible settlement.
        receipt = await db.fetchrow("""
            SELECT r.refunded_cny FROM public.synthos_profit_receipts r
             WHERE r.id=$1 AND r.funding_source='paid'
               AND NOT EXISTS (SELECT FROM public.synthos_profit_excluded_users x WHERE x.id=r.user_id)
        """, request_id)
        if not receipt or (kind == "refund" and receipt["refunded_cny"] is None):
            raise HTTPException(409, "未找到对应的已确认收款或退款，请刷新")
    prefix = f"request:{request_id}:"
    rows = await db.fetch("""
        SELECT * FROM public.synthos_cash_current WHERE entry_key IN ($1,$2)
    """, prefix + "income", prefix + "refund")
    pair = {r["kind"]: r for r in rows}
    old = pair.get(kind)
    if only_if_missing and old and old["occurred_at"] is not None:
        return
    if same_time(old, at, day_only):
        return
    check_revision(old, version)
    other = pair.get("income" if kind == "refund" else "refund")
    if at and other and other["occurred_at"]:
        then = other["occurred_at"].astimezone(TOKYO)
        income, refund = (at, then) if kind == "income" else (then, at)
        if day_only or other["day_only"]:
            income, refund = income.date(), refund.date()
        if refund < income:
            raise HTTPException(400, "退款时间不能早于实际收款时间，请先核对收款和退款日期")
    await db.execute("""
        INSERT INTO public.synthos_cash_ledger (entry_key,version,kind,occurred_at,day_only,actor_id)
        VALUES ($1,$2,$3,$4,$5,$6)
    """, prefix + kind, old["version"] + 1 if old else 1, kind, at, bool(at and day_only), actor)


def original_amount(change):
    if change.currency == "CNY":
        if "amount" in change.model_fields_set:
            raise HTTPException(400, "人民币流水只需填写人民币金额")
        return cash_amount(change.amount_cny)
    if change.kind != "expense" or "amount_cny" in change.model_fields_set:
        raise HTTPException(400, "仅支出可登记日元，请勿同时填写人民币金额")
    if not re.fullmatch(r"[1-9][0-9]{0,11}", change.amount or ""):
        raise HTTPException(400, "请填写正整数日元金额，最多 12 位")
    return Decimal(change.amount)


async def jpy_rate(db, at):
    rate = await db.fetchval("""
        SELECT amount FROM public.synthos_profit_cost_settings
        WHERE kind='rate' AND target='JPY' AND effective_month <= $1
        ORDER BY effective_month DESC LIMIT 1
    """, at.astimezone(TOKYO).date().replace(day=1))
    if not rate or rate <= 0:
        raise HTTPException(400, "付款月份缺少日元汇率，请先在月度盈亏设置")
    return rate


async def write_manual(db, change, actor):
    """Record actual cash once. A date correction preserves the original FX snapshot."""
    if not db.is_in_transaction():
        raise RuntimeError("Manual entries must be written in the caller's transaction")
    # Serialize these infrequent, admin-only writes so duplicate checks also cover different client IDs.
    await db.execute("SELECT pg_advisory_xact_lock(1947651, 803)")
    creating = isinstance(change, Create)
    void = isinstance(change, Void)
    key = "manual:" + str(change.client_id) if creating else change.key
    if not MANUAL_KEY.fullmatch(key):
        raise HTTPException(400, "只能作废或修改手工流水")
    if creating:
        kind, title, account = change.kind, change.title.strip(), change.account_id
        currency, original = change.currency, original_amount(change)
        if not title or not title.isprintable():
            raise HTTPException(400, "请填写单行收支说明或凭据编号")
        if account is not None and (kind != "expense" or not await db.fetchval("""
            SELECT EXISTS (SELECT FROM public.synthos_profit_account_history WHERE account_id=$1)
        """, account)):
            raise HTTPException(400, "仅支出可关联已有上游账号")
        at, day = validate_time(change.occurred_at, change.day_only), change.day_only
        initial = await db.fetchrow("""
            SELECT * FROM public.synthos_cash_ledger WHERE entry_key=$1 AND version=1
        """, key)
        if initial:
            if (same_time(initial, at, day) and initial["kind"] == kind and initial["title"] == title
                    and initial["currency"] == currency and initial["amount"] == original
                    and initial["account_id"] == account):
                return
            raise HTTPException(409, "提交编号已被使用，请刷新后核对")
        rate = await jpy_rate(db, at) if currency == "JPY" else Decimal(1)
        converted = original * rate
        amount = converted.quantize(Decimal(".01"), rounding=ROUND_HALF_UP) if converted < 10**12 else converted
        if not 0 < amount < 10**12:
            raise HTTPException(400, "折算人民币金额超出记录范围，请核对原币金额及汇率")
        revision = 1
    else:
        old = await db.fetchrow("SELECT * FROM public.synthos_cash_current WHERE entry_key=$1", key)
        if not old:
            raise HTTPException(404, "没有找到此笔流水")
        if old["voided"]:
            if void:
                return
            raise HTTPException(409, "此笔流水已作废，请刷新")
        kind, title, account, amount = old["kind"], old["title"], old["account_id"], old["amount_cny"]
        currency, original, rate = old["currency"], old["amount"], old["rate"]
        if void:
            at, day = old["occurred_at"], old["day_only"]
        else:
            at, day = validate_time(change.occurred_at, change.day_only), change.day_only
            if same_time(old, at, day):
                return
        check_revision(old, change.version)
        revision = old["version"] + 1
    if not void and await db.fetchval("""
        SELECT EXISTS (SELECT FROM public.synthos_cash_current WHERE NOT voided AND entry_key<>$1
            AND kind=$2 AND title=$3 AND account_id IS NOT DISTINCT FROM $4
            AND currency=$5 AND amount=$6 AND occurred_at=$7)
    """, key, kind, title, account, currency, original, at):
        raise HTTPException(409, "已有相同的手工流水，请核对或补充不同的凭据编号")
    await db.execute("""
        INSERT INTO public.synthos_cash_ledger
          (entry_key,version,kind,occurred_at,day_only,actor_id,amount_cny,title,account_id,voided,currency,amount,rate)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    """, key, revision, kind, at, day, actor, amount, title, account, void, currency, original, rate)


@router.put("")
async def edit_ledger(change: Create | Redate | Void, request: Request):
    from onboarding import authenticate, ok, trusted_actor
    state = authenticate(request, "admin")
    actor = trusted_actor(request)
    try:
        async with state.synthos_db.acquire() as db, db.transaction():
            match = REQUEST_KEY.fullmatch(change.key) if isinstance(change, Redate) else None
            if match:
                await set_receipt_time(db, int(match[1]), match[2], change.occurred_at, actor,
                                       day_only=change.day_only, version=change.version)
            else:
                await write_manual(db, change, actor)
        return ok({"saved": True})
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.status_code, "message": exc.detail})


def iso(at):
    return at.astimezone(TOKYO).isoformat() if at else None


def entry(key, kind, source, title, amount, at, recorded_at, journal=None):
    extra = {}
    if source == "manual":
        yen = journal["currency"] == "JPY"
        extra = {"currency": journal["currency"], "rate": format(journal["rate"].normalize(), "f"),
                 "amount": f"{journal['amount']:.0f}" if yen else f"{journal['amount']:.2f}"}
    return {**extra, "key": key, "kind": kind, "source": source, "title": title,
            "amount_cny": f"{amount:.2f}" if amount is not None else None,
            "occurred_at": iso(at), "recorded_at": iso(recorded_at),
            "day_only": journal["day_only"] if journal else False,
            "version": journal["version"] if journal else 0,
            "account_id": journal["account_id"] if journal else None}


async def append_receipts(db, entries, journal):
    receipts = await db.fetch("""
        SELECT r.id,r.plan,r.months,r.received_cny,r.refunded_cny,r.refunded_at,r.funding_source,
               coalesce(s.reconciled_at,r.approved_at) AS recorded_at
          FROM public.synthos_profit_receipts r JOIN public.synthos_requests s USING(id)
         WHERE (r.funding_source='paid' OR r.funding_source IS NULL)
           AND NOT EXISTS (SELECT FROM public.synthos_profit_excluded_users x WHERE x.id=r.user_id)
    """)
    unresolved = 0
    for r in receipts:
        if not r["funding_source"]:
            unresolved += 1
            continue
        plan = "按量充值" if r["plan"] == "paygo" else (r["plan"] or "订阅").capitalize()
        term = f" · {r['months']} 个月" if r["months"] else ""
        title = f"{plan}{term} · 申请 #{r['id']}"
        for kind, amount, when in (("income", r["received_cny"], r["recorded_at"]),
                                   ("refund", r["refunded_cny"], r["refunded_at"])):
            if amount:
                key = f"request:{r['id']}:{kind}"
                stamp = journal.get(key)
                entries.append(entry(key, kind, "request", title, amount,
                                     stamp["occurred_at"] if stamp else None, when, stamp))
    return unresolved


async def append_orders(db, entries):
    from profit import refund_cash
    # Use the latest rate effective at each event's Tokyo month. A refund can be in a later month.
    orders = await db.fetch("""
        SELECT o.id,o.order_type,o.currency,o.amount,o.pay_amount,o.refund_amount,
               e.kind,e.occurred_at,
               CASE WHEN o.currency='CNY' THEN 1 ELSE (
                   SELECT s.amount FROM public.synthos_profit_cost_settings s
                    WHERE s.kind='rate' AND s.target=o.currency
                      AND s.effective_month <= (e.occurred_at AT TIME ZONE 'Asia/Tokyo')::date
                    ORDER BY s.effective_month DESC LIMIT 1
               ) END AS rate
          FROM public.synthos_profit_orders o
          CROSS JOIN LATERAL (VALUES ('income',o.paid_at),('refund',o.refund_at)) AS e(kind,occurred_at)
         WHERE e.occurred_at IS NOT NULL
           AND NOT EXISTS (SELECT FROM public.synthos_profit_excluded_users x WHERE x.id=o.user_id)
    """)
    for row in orders:
        currency, kind, paid = row["currency"], row["kind"], row["pay_amount"]
        value = paid if kind == "income" else refund_cash(row["amount"], paid, row["refund_amount"], currency)
        if value <= 0:
            continue
        cny = (value * row["rate"]).quantize(Decimal(".01"), rounding=ROUND_HALF_UP) if row["rate"] else None
        plan = "按量充值" if row["order_type"] == "balance" else "订阅"
        title = f"{plan} · 原生订单 #{row['id']}"
        if currency != "CNY":
            title += f" · {value} {currency}" + (" 参考折算" if cny is not None else " 待补汇率")
        entries.append(entry(f"order:{row['id']}:{kind}", kind, "order", title, cny, row["occurred_at"], None))


def totals(entries):
    sums = dict.fromkeys(("income", "expense", "refund"), Decimal(0))
    missing_fx = missing_time = 0
    jpy_cost = 0
    for row in entries:
        if row["kind"] == "expense" and row.get("currency") == "JPY":
            jpy_cost += int(row["amount"])
        if row["occurred_at"] is None:
            missing_time += 1
        if row["amount_cny"] is None:
            missing_fx += 1
        else:
            sums[row["kind"]] += Decimal(row["amount_cny"])
    net = sums["income"] - sums["refund"] - sums["expense"]
    return {"received_cny": f"{sums['income']:.2f}", "refunds_cny": f"{sums['refund']:.2f}",
            "cost_cny": f"{sums['expense']:.2f}", "net_cny": f"{net:.2f}",
            "missing_time": missing_time, "missing_fx": missing_fx, "jpy_cost": str(jpy_cost)}


async def read_ledger(db):
    rows = await db.fetch("""
        SELECT c.*,initial.recorded_at AS created_at FROM public.synthos_cash_current c
        JOIN public.synthos_cash_ledger initial ON initial.entry_key=c.entry_key AND initial.version=1
        WHERE NOT c.voided
    """)
    journal = {r["entry_key"]: r for r in rows}
    entries = [entry(key, r["kind"], "manual", r["title"], r["amount_cny"], r["occurred_at"], r["created_at"], r)
               for key, r in journal.items() if key.startswith("manual:")]
    unresolved = await append_receipts(db, entries, journal)
    await append_orders(db, entries)
    entries.sort(key=lambda e: (e["occurred_at"] or e["recorded_at"] or "", e["key"]), reverse=True)
    accounts = await db.fetch("""
        SELECT DISTINCT ON (account_id) account_id AS id,name FROM public.synthos_profit_account_history
        ORDER BY account_id,started_at DESC
    """)
    return {**totals(entries), "unresolved": unresolved, "entries": entries, "accounts": [dict(a) for a in accounts]}


@router.get("")
async def get_ledger(request: Request):
    from onboarding import authenticate, ok, trusted_actor
    state = authenticate(request, "admin")
    trusted_actor(request)
    async with state.synthos_db.acquire() as db, db.transaction(isolation="repeatable_read", readonly=True):
        return ok(await read_ledger(db))
