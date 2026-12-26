"""Administrator-only cash receipts and wallet funding attribution by Tokyo calendar month."""
from collections import deque
from dataclasses import dataclass
from datetime import date, datetime
from decimal import Decimal, ROUND_HALF_UP
from itertools import chain
import re
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Request

from onboarding import authenticate, ok, trusted_actor
from pricing import PAYGO_MARKUP
from profit_costs import costs, save_costs

router = APIRouter(prefix="/internal/synthos/admin/requests/profit")
TOKYO = ZoneInfo("Asia/Tokyo")
ZERO = Decimal(0)
CENT = Decimal(".01")


def report_month(raw):
    if raw is None:
        return datetime.now(TOKYO).date().replace(day=1)
    if not re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", raw) or not 1 <= int(raw[:4]) <= 9998:
        raise HTTPException(400, "月份格式为 YYYY-MM")
    month = date.fromisoformat(raw + "-01")
    if month > datetime.now(TOKYO).date():
        raise HTTPException(400, "请选择当月或历史月份")
    return month


def monthly_bounds(month):
    year, month_after = divmod(month.month, 12)
    return (datetime(month.year, month.month, 1, tzinfo=TOKYO),
            datetime(month.year + year, month_after + 1, 1, tzinfo=TOKYO))


@dataclass
class Credit:
    source: str | None
    available: Decimal
    unit_cny: Decimal | None
    unconverted_currency: str | None


class Allocation:
    """Spend trial grants first, then other known wallet credits in grant order."""
    def __init__(self):
        self.trials = deque()
        self.other = deque()
        self.by_ref = {}

    def credit(self, source, ref, amount, face, unconverted_currency=None):
        if amount <= 0:
            return
        lot = Credit(source, amount, None if face is None else face / amount, unconverted_currency)
        (self.trials if source == "trial" else self.other).append(lot)
        self.by_ref[ref] = lot

    def withdraw(self, ref, amount):
        lot = self.by_ref.get(ref)
        if lot is not None:
            returned = min(lot.available, amount)
            lot.available -= returned
            amount -= returned
        # Native refunds debit the user's shared wallet even after this lot was
        # spent. Exhaust the remaining funds without classifying it as usage.
        if amount > 0:
            self.consume(amount)

    def consume(self, amount, unconverted_currencies=None):
        used = dict.fromkeys(("trial_usd", "trial_cny", "paid_usd", "paid_cny", "unknown_usd"), ZERO)
        for queue in (self.trials, self.other):
            while queue and amount > 0:
                lot = queue[0]
                debit = min(amount, lot.available)
                amount -= debit
                lot.available -= debit
                if lot.source in ("trial", "paid") and lot.unit_cny is not None:
                    used[lot.source + "_usd"] += debit
                    used[lot.source + "_cny"] += debit * lot.unit_cny
                else:
                    used["unknown_usd"] += debit
                    if debit and lot.unconverted_currency is not None and unconverted_currencies is not None:
                        unconverted_currencies.add(lot.unconverted_currency)
                if lot.available == 0:
                    queue.popleft()
        used["unknown_usd"] += amount
        return used


# A grant or a calendar boundary is the only time funding attribution can
# change. Aggregate index ranges in PostgreSQL, including pre-month usage
# needed for opening balances, rather than sending all request logs to Python.
WALLET_EVENTS = """
SELECT user_id,at,CASE WHEN source='withdraw' THEN 1 ELSE 0 END AS step,
       ref,source,usd,face,currency,0::numeric AS base FROM funding
UNION ALL
SELECT p.user_id,p.at,2,'','spend',s.debit,NULL,NULL,s.base
FROM periods p CROSS JOIN LATERAL (
    SELECT sum(wallet_usd) AS debit,sum(base_usd) AS base FROM public.synthos_wallet_spend w
    WHERE w.user_id=p.user_id AND w.spent_at>=p.at AND w.spent_at<p.until
) s WHERE s.debit IS NOT NULL
ORDER BY user_id,at,step,ref
"""

WALLET = """
WITH consumers AS MATERIALIZED (
    SELECT DISTINCT w.user_id FROM public.synthos_wallet_spend w
    WHERE w.spent_at >= $1 AND w.spent_at < $2 AND NOT EXISTS (
        SELECT 1 FROM public.synthos_profit_excluded_users x WHERE x.id=w.user_id
    )
), funding AS MATERIALIZED (
    SELECT f.* FROM public.synthos_profit_wallet_funding f JOIN consumers USING (user_id) WHERE f.at < $2
), boundaries AS (
    SELECT user_id,$1::timestamptz AS at FROM consumers UNION SELECT user_id,at FROM funding
), periods AS (
    SELECT *,lead(at,1,$2::timestamptz) OVER (PARTITION BY user_id ORDER BY at) AS until FROM boundaries
)
""" + WALLET_EVENTS

WALLET_BALANCES = """
WITH funding AS MATERIALIZED (
    SELECT f.* FROM public.synthos_profit_wallet_funding f
    WHERE f.at < $1 AND f.user_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.synthos_profit_excluded_users x WHERE x.id=f.user_id
    )
), boundaries AS (
    SELECT DISTINCT user_id,at FROM funding
), periods AS (
    SELECT *,lead(at,1,$1::timestamptz) OVER (PARTITION BY user_id ORDER BY at) AS until FROM boundaries
)
""" + WALLET_EVENTS


def apply_wallet_event(wallet, row, rates, unconverted_currencies=None):
    source, amount = row["source"], row["usd"]
    if source == "spend":
        return wallet.consume(amount, unconverted_currencies)
    if source == "withdraw":
        wallet.withdraw(row["ref"], amount)
    else:
        currency, face = row["currency"], row["face"]
        rate = rates.get(currency)
        unconverted_currency = currency if source == "paid" and face is not None and rate is None else None
        wallet.credit(source, row["ref"], amount,
                      face * rate if rate is not None and face is not None else None, unconverted_currency)


async def usage(db, start, end, rates):
    base = ZERO
    missing = set()
    totals = dict.fromkeys(("trial_usd", "trial_cny", "paid_usd", "paid_cny", "unknown_usd"), ZERO)
    last_user = None
    async for row in db.cursor(WALLET, start, end):
        if row["user_id"] != last_user:
            wallet = Allocation()
            last_user = row["user_id"]
        in_month = row["at"] >= start
        used = apply_wallet_event(wallet, row, rates, missing if in_month else None)
        if used is not None and in_month:
            base += row["base"]
            for key, value in used.items():
                totals[key] += value

    converted = base * rates["USD"]
    return {"paygo_base_usd": base, "paygo_base_cny": converted, "paygo_billed_cny": converted * PAYGO_MARKUP,
            "markup_cny": converted * (PAYGO_MARKUP - 1), "trial_used_cny": totals["trial_cny"],
            "trial_base_usd": totals["trial_usd"], "paid_usage_cny": totals["paid_cny"],
            "paid_base_usd": totals["paid_usd"], "unattributed_usage_usd": totals["unknown_usd"],
            "unconverted_currencies": missing}


async def prepaid_balances(db, cutoff, rates):
    liability = unattributed = ZERO
    missing = set()
    wallet = Allocation()
    last_user = None

    def add_balances():
        nonlocal liability, unattributed
        for lot in chain(wallet.trials, wallet.other):
            if lot.source == "paid" and lot.unit_cny is not None:
                liability += lot.available * lot.unit_cny
            else:
                unattributed += lot.available
                if lot.available and lot.unconverted_currency is not None:
                    missing.add(lot.unconverted_currency)

    async for row in db.cursor(WALLET_BALANCES, cutoff):
        if row["user_id"] != last_user:
            add_balances()
            wallet = Allocation()
            last_user = row["user_id"]
        apply_wallet_event(wallet, row, rates)
    add_balances()
    return liability, unattributed, missing


def refund_cash(amount, paid, refunded, currency):
    if amount <= 0 or refunded <= 0:
        return ZERO
    zero_digits = "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF ISK UGX".split()
    three_digits = "BHD IQD JOD KWD LYD OMR TND".split()
    quantum = Decimal(1) if currency in zero_digits else Decimal(".001") if currency in three_digits else CENT
    tolerance = Decimal(".0005") if currency in three_digits else CENT
    cash = paid if amount - refunded <= tolerance else paid * refunded / amount
    return cash.quantize(quantum, rounding=ROUND_HALF_UP)


async def native_order_cash(db, start, end, rates):
    paygo = plans = refunds = ZERO
    missing = set()
    orders = await db.fetch("""
        SELECT o.* FROM public.synthos_profit_orders o
        WHERE ((paid_at >= $1 AND paid_at < $2) OR (refund_at >= $1 AND refund_at < $2))
          AND NOT EXISTS (SELECT 1 FROM public.synthos_profit_excluded_users x WHERE x.id=o.user_id)
    """, start, end)
    for order in orders:
        curr = order["currency"]
        value = order["pay_amount"] if start <= order["paid_at"] < end else ZERO
        refund = ZERO
        if order["refund_at"] is not None and start <= order["refund_at"] < end:
            refund = refund_cash(order["amount"], order["pay_amount"], order["refund_amount"], curr)
            value -= refund
        if curr not in rates:
            if value:
                missing.add(curr)
            continue
        refunds += refund * rates[curr]
        if order["order_type"] == "balance":
            paygo += value * rates[curr]
        else:
            plans += value * rates[curr]
    return paygo, plans, refunds, missing


async def receipts(db, start, end, rates, *, orders=None):
    rows = await db.fetch("""
        SELECT r.id,r.state,r.plan,r.funding_source,r.received_cny,r.amount,r.approved_at,
               r.months,r.refunded_cny,r.refunded_at,
               i.occurred_at AS received_at,i.day_only AS received_day_only,
               f.occurred_at AS refund_at,f.day_only AS refund_day_only
        FROM public.synthos_profit_receipts r
        LEFT JOIN public.synthos_cash_current i ON i.entry_key='request:'||r.id::text||':income'
        LEFT JOIN public.synthos_cash_current f ON f.entry_key='request:'||r.id::text||':refund'
        WHERE ((COALESCE(i.occurred_at,r.approved_at) >= $1 AND COALESCE(i.occurred_at,r.approved_at) < $2
                AND (r.funding_source IS NULL OR r.funding_source IN ('paid','void')))
               OR (r.funding_source='paid' AND COALESCE(f.occurred_at,r.refunded_at) >= $1
                   AND COALESCE(f.occurred_at,r.refunded_at) < $2))
          AND NOT EXISTS (SELECT 1 FROM public.synthos_profit_excluded_users x WHERE x.id=r.user_id)
        ORDER BY approved_at,id
    """, start, end)
    paygo = plans = refunds = ZERO
    unresolved = []
    voided = []
    paid_receipts = []
    for row in rows:
        if row["funding_source"] is None:
            unresolved.append({key: row[key] for key in ("id", "plan", "amount", "approved_at", "state", "months")})
            continue
        if row["funding_source"] == "void":
            voided.append({key: row[key] for key in ("id", "plan", "amount", "approved_at", "months")})
            continue
        value = ZERO
        if start <= (row["received_at"] or row["approved_at"]) < end:
            value = row["received_cny"]
            paid_receipts.append({key: row[key] for key in (
                "id", "plan", "received_cny", "approved_at", "months", "refunded_cny", "refunded_at",
            )})
            if row["received_at"] is not None:
                paid_receipts[-1].update(received_at=row["received_at"], received_day_only=row["received_day_only"])
            if row["refund_at"] is not None:
                paid_receipts[-1].update(refund_at=row["refund_at"], refund_day_only=row["refund_day_only"])
        refund_at = row["refund_at"] or row["refunded_at"]
        if row["refunded_cny"] is not None and refund_at is not None and start <= refund_at < end:
            refunds += row["refunded_cny"]
            value -= row["refunded_cny"]
        if row["plan"] == "paygo":
            paygo += value
        else:
            plans += value

    order_paygo, order_plans, order_refunds, missing = (
        orders if orders is not None else await native_order_cash(db, start, end, rates)
    )
    paygo += order_paygo
    plans += order_plans
    manual = await db.fetchval("""
        SELECT COALESCE(sum(amount_cny),0) FROM public.synthos_cash_current
         WHERE entry_key LIKE 'manual:%' AND kind='income' AND NOT voided AND occurred_at >= $1 AND occurred_at < $2
    """, start, end)
    return {"paid_paygo_cny": paygo, "paid_plans_cny": plans, "manual_cny": manual, "revenue_cny": paygo + plans + manual,
            "refunds_cny": refunds + order_refunds, "paid_receipts": paid_receipts, "voided_receipts": voided,
            "unresolved": unresolved, "unconverted_currencies": sorted(missing)}


def month_offset(first, month):
    return (month.year - first.year) * 12 + month.month - first.month


def scheduled_subtotal(amount, months, elapsed):
    if elapsed <= 0:
        return ZERO
    if elapsed >= months:
        return amount
    share = (amount / months).quantize(CENT, rounding=ROUND_HALF_UP)
    return min(amount, share * elapsed)


def subscription_recognition(received, months, approved_month, refund, refund_month, month):
    elapsed = month_offset(approved_month, month) + 1
    before_refund = month_offset(approved_month, refund_month) if refund and refund_month is not None else None

    def recognized_through(elapsed_months):
        if before_refund is None or elapsed_months <= before_refund:
            return scheduled_subtotal(received, months, elapsed_months)
        earned = scheduled_subtotal(received, months, before_refund)
        remaining = received - earned - refund
        # A refund beyond the unearned amount reverses earned revenue in the refund month.
        return earned + min(ZERO, remaining) + scheduled_subtotal(
            max(ZERO, remaining), months - before_refund, elapsed_months - before_refund,
        )

    through_month = recognized_through(elapsed)
    recognized = (through_month - recognized_through(elapsed - 1)).quantize(CENT)
    net_received = received - refund if before_refund is not None and elapsed > before_refund else received
    return recognized, max(ZERO, net_received - through_month)


def amortize(received, months, approved_month, refund, refund_month, month):
    return subscription_recognition(received, months, approved_month, refund, refund_month, month)[0]


async def subscription_totals(db, start, end):
    rows = await db.fetch("""
        SELECT r.received_cny,coalesce(r.months, CASE WHEN r.plan='ultra' THEN 12 ELSE 1 END) AS months,
               r.approved_at,r.refunded_cny,r.refunded_at
        FROM public.synthos_profit_receipts r
        WHERE r.funding_source='paid' AND r.plan IN ('mini','plus','pro','ultra')
          AND r.approved_at < $2 AND (
              ((date_trunc('month',r.approved_at AT TIME ZONE 'Asia/Tokyo')
                + coalesce(r.months, CASE WHEN r.plan='ultra' THEN 12 ELSE 1 END) * interval '1 month')
                AT TIME ZONE 'Asia/Tokyo') > $1
              OR (r.refunded_at >= $1 AND r.refunded_at < $2)
          )
          AND NOT EXISTS (SELECT 1 FROM public.synthos_profit_excluded_users x WHERE x.id=r.user_id)
    """, start, end)
    subscriptions = deferred = ZERO
    for row in rows:
        approved_month = row["approved_at"].astimezone(TOKYO).date().replace(day=1)
        refund_month = (row["refunded_at"].astimezone(TOKYO).date().replace(day=1)
                        if row["refunded_at"] is not None else None)
        recognized, unearned = subscription_recognition(
            row["received_cny"], row["months"], approved_month, row["refunded_cny"], refund_month, start.date(),
        )
        subscriptions += recognized
        deferred += unearned
    return subscriptions, deferred


def profit_totals(revenue, fixed_cost):
    ratio = revenue * 100 / fixed_cost if fixed_cost else None
    return revenue - fixed_cost, ratio


def estimate_reasons(fixed, finance):
    reasons = []
    if any(account["amount"] is None for account in fixed["accounts"]):
        reasons.append("部分账号月费未设置")
    if finance["unconverted_currencies"] or any(
            account["amount"] is not None and account["cny"] is None for account in fixed["accounts"]):
        reasons.append("存在未设置汇率的币种")
    if not fixed["history_complete"]:
        reasons.append("成本追踪起点晚于月初")
    return reasons


@router.get("")
async def report(request: Request, month: str | None = None):
    state = authenticate(request, "admin")
    selected = report_month(month)
    start, end = monthly_bounds(selected)
    cutoff = min(end, datetime.now(TOKYO))
    async with state.synthos_db.acquire() as db, db.transaction(isolation="repeatable_read", readonly=True):
        excluded_count = await db.fetchval("SELECT count(*) FROM public.synthos_profit_excluded_users")
        fixed = await costs(db, selected)
        rates = {k: Decimal(str(v)) for k, v in fixed["rates"].items()}
        orders = await native_order_cash(db, start, end, rates)
        finance = await receipts(db, start, end, rates, orders=orders)
        detail = await usage(db, start, end, rates)
        usage_currencies = detail.pop("unconverted_currencies")
        finance.update(detail)
        subscriptions, deferred = await subscription_totals(db, start, end)
        liability, unattributed, balance_currencies = await prepaid_balances(db, cutoff, rates)
    finance["unconverted_currencies"] = sorted(usage_currencies.union(balance_currencies, finance["unconverted_currencies"]))
    paygo_usage = finance["paid_usage_cny"]
    accrual_revenue = subscriptions + orders[1] + paygo_usage
    finance.update(accrual={"subscriptions_cny": subscriptions, "orders_cny": orders[1],
                            "paygo_usage_cny": paygo_usage, "revenue_cny": accrual_revenue},
                   deferred_subscription_cny=deferred, prepaid_liability_cny=liability,
                   unattributed_balance_usd=unattributed)
    fixed_cost = Decimal(str(fixed["cost_cny"]))
    net, percent = profit_totals(finance["revenue_cny"], fixed_cost)
    accrual_net, accrual_percent = profit_totals(accrual_revenue, fixed_cost)
    reasons = estimate_reasons(fixed, finance)
    return ok({"month": selected.strftime("%Y-%m"), "excluded_user_count": excluded_count, "costs": fixed, "finance": finance,
               "net_cny": net, "break_even_pct": percent,
               "accrual_net_cny": accrual_net, "accrual_break_even_pct": accrual_percent,
               "estimated": bool(reasons), "estimate_reasons": reasons})


@router.get("/exclusions")
async def exclusions(request: Request):
    state = authenticate(request, "admin")
    trusted_actor(request)
    rows = await state.synthos_db.fetch("""
        SELECT id,email,username,deleted_at FROM public.synthos_profit_excluded_users ORDER BY id
    """)
    return ok({"users": [dict(row) for row in rows]})


@router.put("/costs")
async def configure(changes: dict, request: Request, month: str):
    state = authenticate(request, "admin")
    selected = report_month(month)
    async with state.synthos_db.acquire() as db, db.transaction():
        await save_costs(db, selected, changes)
    return ok({"month": month})
