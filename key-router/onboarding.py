"""SynthOS request handling. Durable workflow state lives in Sub2API PostgreSQL."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from hashlib import sha256
from hmac import compare_digest, new as hmac_new
import json
import logging
from math import ceil
from os import environ
import re
from secrets import choice, token_urlsafe
from typing import Literal
from uuid import UUID

import asyncpg
import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr

from cash_ledger import set_receipt_time, validate_time
from trial_access import trial_for_key
from usage_display import public_membership
from pricing import PAYGO_MARKUP, TRIAL_FACE_CNY, RateCache, cash_amount, issue_quote, markup_value, settlement, trial_settlement


router = APIRouter(prefix="/internal/synthos")
log = logging.getLogger(__name__)
PLANS = {"mini": ("Mini", 30), "plus": ("Plus", 30), "pro": ("Pro", 30),
         "ultra": ("Ultra", 360), "paygo": ("PayGo", 0)}
WEBUI = environ.get("SYNTHOS_WEBUI_URL", "http://open-webui:8080").rstrip("/")
REQUEST_FIELDS = (
    "id, webui_id, email, display_name, kind, plan, state, decision_plan, decision_credit, "
    "decision_fx, receipt, created_at, payment_code, payment_note"
)
APPROVAL_FIELDS = REQUEST_FIELDS + ", decision_months, funding_source, received_cny, funded_user_id"
MONTH_DAYS = 30
# Published prices are references. Always record the amount actually received.
SUBSCRIPTION_OFFERS = {
    "mini":  {"price": 39, "months": 1, "daily": 2, "weekly": 10, "monthly": 30, "rpm": 5},
    "plus":  {"price": 79, "months": 1, "daily": 5, "weekly": 25, "monthly": 80, "rpm": 10},
    "pro":   {"price": 129, "months": 1, "daily": 8, "weekly": 40, "monthly": 130, "rpm": 20},
    "ultra": {"price": 1419, "months": 12, "daily": None, "weekly": 40, "monthly": 130,
              "rpm": 4, "concurrency": 1},
}
MAX_MONTHS = 36500 // MONTH_DAYS
MAX_EXPIRY = datetime(2099, 12, 31, 23, 59, 59, tzinfo=timezone.utc)
PAYMENT_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
rates = RateCache()


class Event(BaseModel):
    webui_id: UUID
    email: str
    display_name: str = ""
    kind: str = "registration"
    plan: str | None = None
    request_id: StrictInt | None = Field(default=None, gt=0)
    payment_note: str | None = Field(default=None, max_length=120)


class Decision(BaseModel):
    received_at: datetime | None = None
    plan: str | None = None
    credit: str | None = None
    received_cny: str | None = None
    markup: str | None = None
    quote_token: str | None = None
    subscription_months: StrictInt | None = Field(default=None, ge=1, le=MAX_MONTHS)


class Rejection(BaseModel):
    # Both fields are required, even when empty, to detect a stale confirmation.
    model_config = ConfigDict(extra="forbid")
    payment_code: StrictStr | None = Field(max_length=4)
    payment_note: StrictStr | None = Field(max_length=120)


class HistoryQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    page: StrictInt = Field(default=1, ge=1, le=2**31 - 1)
    search: StrictStr = Field(default="", max_length=254, pattern=r"^[^\x00]*$")
    state: Literal["all", "completed", "rejected"] = "all"
    kind: Literal["all", "registration", "paygo", "subscription"] = "all"


class Reconciliation(BaseModel):
    received_at: datetime | None = None
    refund_at: datetime | None = None
    day_only: bool = False
    source: str
    received_cny: str | None = None
    refunded_cny: str | None = None
    service_months: StrictInt | None = None


class DefaultPricing(BaseModel):
    markup: str


def authenticate(request, role):
    state = request.app.state
    secret = state.synthos_web if role == "web" else state.synthos_admin
    if not compare_digest(request.headers.get("x-synthos-service", "").encode(), secret.encode()):
        raise HTTPException(403, "内部服务身份校验失败")
    return state


def ok(payload):
    return {"code": 0, "data": payload}


def safe_row(row, *, admin=False):
    result = dict(row) | {"webui_id": str(row["webui_id"]), "created_at": row["created_at"].isoformat(),
                          "decision_credit": str(row["decision_credit"]) if row["decision_credit"] is not None else None}
    decision_fx = result.pop("decision_fx")
    if admin:
        result["decision_fx"] = json.loads(decision_fx) if decision_fx else None
        # asyncpg returns jsonb as text. The approval UI reads receipt.expires_at.
        if isinstance(result.get("receipt"), str):
            result["receipt"] = json.loads(result["receipt"])
        if result.get("received_cny") is not None:
            result["received_cny"] = f"{result['received_cny']:.2f}"
    else:
        result.pop("receipt")
    return result


def canonical(value):
    email = value.strip().lower()
    if len(email) > 254 or email.count("@") != 1 or any(ch.isspace() for ch in email):
        raise HTTPException(400, "邮箱格式无效")
    return email


async def new_purchase(db, event, email):
    for _ in range(12):
        code = "".join(choice(PAYMENT_CODE_ALPHABET) for _ in range(4))
        row = await db.fetchrow(f"""
            INSERT INTO public.synthos_requests(webui_id,email,display_name,kind,plan,payment_code,payment_note)
            VALUES($1,$2,$3,'purchase',$4,$5,$6)
            ON CONFLICT (payment_code) DO NOTHING RETURNING {REQUEST_FIELDS}
        """, event.webui_id, email, event.display_name[:120], event.plan, code, (event.payment_note or "").strip() or None)
        if row:
            return row
    raise HTTPException(503, "暂时无法分配付款识别码，请重试")


@router.post("/events")
async def submit(event: Event, request: Request):
    state = authenticate(request, "web")
    email = canonical(event.email)
    if (event.kind == "registration" and event.plan is not None) or (
            event.kind == "purchase" and event.plan not in PLANS) or event.kind not in ("registration", "purchase"):
        raise HTTPException(400, "请选择有效的申请类型和套餐")
    if event.kind != "purchase" and (event.request_id is not None or event.payment_note is not None):
        raise HTTPException(400, "只有套餐申请可以填写付款备注")
    if event.request_id is not None and event.request_id >= 2**63:
        raise HTTPException(400, "申请编号无效")
    if event.payment_note is not None and any(ord(char) < 32 or char in "\x7f\x85\u2028\u2029" for char in event.payment_note):
        raise HTTPException(400, "付款备注只能包含单行可显示文字")
    async with state.synthos_db.acquire() as db:
        # Serialize submit and approval for the same portal identity, share the
        # database lock across gateway workers and process restarts.
        await take_lock(db, email)
        try:
            existing = await db.fetchrow(f"""
                SELECT {REQUEST_FIELDS} FROM public.synthos_requests
                WHERE webui_id=$1 AND kind=$2 AND (kind='registration' OR state IN ('pending','applying','ready'))
                ORDER BY id DESC LIMIT 1
            """, event.webui_id, event.kind)
            if event.request_id is not None and (not existing or existing["id"] != event.request_id):
                rejected = await db.fetchval("""
                    SELECT EXISTS (SELECT 1 FROM public.synthos_requests
                        WHERE id=$1 AND webui_id=$2 AND email=$3 AND kind='purchase' AND state='rejected')
                """, event.request_id, event.webui_id, email)
                if rejected:
                    raise HTTPException(409, "该申请已驳回，请勿继续付款。如已付款请联系管理员，未付款可重新申请。")
            if existing and (existing["email"] != email or existing["plan"] != event.plan):
                raise HTTPException(409, "已有另一项待审核申请，请先联系管理员处理")
            if event.request_id is not None:
                if not existing or existing["id"] != event.request_id or existing["state"] != "pending":
                    raise HTTPException(409, "这笔申请已开始处理或已结束，付款备注无法修改")
                row = await db.fetchrow(f"""
                    UPDATE public.synthos_requests SET payment_note=$2,updated_at=now()
                    WHERE id=$1 RETURNING {REQUEST_FIELDS}
                """, event.request_id, (event.payment_note or "").strip() or None)
            elif existing:
                row = existing
            elif event.kind == "purchase":
                row = await new_purchase(db, event, email)
            else:
                row = await db.fetchrow(f"""
                    INSERT INTO public.synthos_requests(webui_id,email,display_name,kind)
                    VALUES($1,$2,$3,'registration') RETURNING {REQUEST_FIELDS}
                """, event.webui_id, email, event.display_name[:120])
        finally:
            await release_lock(db, email)
    return ok(safe_row(row))


@router.get("/status/{webui_id}")
async def status(webui_id: UUID, request: Request):
    state = authenticate(request, "web")
    async with state.synthos_db.acquire() as db:
        rows = await db.fetch(f"""
            SELECT {REQUEST_FIELDS} FROM public.synthos_requests WHERE webui_id=$1 ORDER BY id DESC LIMIT 20
        """, webui_id)
        cancellations = await db.fetch("""
            SELECT request_id, revoked_at FROM public.synthos_subscription_links
            WHERE webui_id=$1 AND revoked_at IS NOT NULL
        """, webui_id)
    # Legacy clients only understand open and completed orders. If the newest
    # purchase was rejected, do not present an older entitlement as its result.
    latest = next((r for r in rows if r["kind"] == "purchase"), None)
    if latest and latest["state"] == "rejected":
        rows = [r for r in rows if r["kind"] != "purchase"]
    else:
        rows = [r for r in rows if r["state"] != "rejected"]
    cancelled = {row["request_id"]: row["revoked_at"].isoformat() for row in cancellations}
    return ok({"requests": [safe_row(row) | {"cancelled_at": cancelled.get(row["id"])} for row in rows]})


@router.get("/access/{webui_id}")
async def model_access(webui_id: UUID, email: str, request: Request):
    state = authenticate(request, "web")
    key = await state.keys.lookup(canonical(email), webui_id)
    return ok({"enabled": bool(key), "trial_only": bool(key) and await trial_for_key(state.keys.pool, key)})


@router.get("/claude-benefit")
async def claude_benefit(request: Request):
    state = authenticate(request, "web")
    config = state.claude_config
    # Legacy clients render monthly trial badges on every card when enabled,
    # even with a zero limit. The Ultra description comes from the plan itself.
    return ok({"enabled": False, "monthly_trial": 0, "annual_enabled": bool(config.models),
               "annual_month": config.annual_month, "annual_window": config.annual_window})


@router.get("/membership/{webui_id}")
async def membership(webui_id: UUID, email: str, request: Request):
    state = authenticate(request, "web")
    email = canonical(email)
    row = await state.synthos_db.fetchrow("""
        WITH profile AS (
            SELECT m.plan, m.group_id, m.user_id FROM public.synthos_memberships m
            WHERE m.webui_id=$1 AND m.email=$2
            UNION ALL
            SELECT NULL, NULL, u.id FROM public.synthos_requests r
            JOIN public.users u ON u.id::text=r.receipt->>'user_id'
            WHERE r.webui_id=$1 AND r.email=$2 AND r.kind='registration' AND r.state='completed'
                AND NOT EXISTS (SELECT 1 FROM public.synthos_memberships m WHERE m.webui_id=$1)
        )
        SELECT p.plan, p.group_id, s.expires_at, u.balance::float8 AS balance_usd
        FROM profile p
        LEFT JOIN public.users u ON u.id=p.user_id AND lower(u.email)=$2 AND u.status='active' AND u.deleted_at IS NULL
        LEFT JOIN public.user_subscriptions s ON s.user_id=u.id AND s.group_id=p.group_id AND s.deleted_at IS NULL
    """, webui_id, email)
    if row is None:
        return ok({"plan": None, "status": "none", "windows": [],
                   "expires_at": None, "remaining_days": None, "balance_usd": None})

    expiry = row["expires_at"].isoformat() if row["expires_at"] else None
    unavailable = {"plan": row["plan"], "billing_plan": row["plan"], "expires_at": expiry,
                   "remaining_days": days_remaining(expiry), "balance_usd": row["balance_usd"],
                   "status": "inactive", "windows": []}
    keys = await state.keys.lookup_route(email, webui_id)
    if keys.primary is None:
        return ok(public_membership(unavailable))
    unavailable["trial_only"] = await trial_for_key(state.keys.pool, keys.primary)
    try:
        upstream = await state.http.get(state.upstream + "/v1/sub2api/synthos-usage",
                                        headers={"Authorization": "Bearer " + keys.primary,
                                                 "X-SynthOS-Service": state.synthos_admin}, timeout=3)
        if upstream.status_code in (401, 403):
            return ok(public_membership(unavailable))
        upstream.raise_for_status()
        usage = upstream.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, "暂时无法读取套餐用量") from None
    using_wallet = keys.subscription is None and keys.paygo is not None
    plan, plan_name = ("paygo" if using_wallet else row["plan"]), None
    group = usage.get("subscription_group_id")
    # The billed group is authoritative for native grants, renewals and plan switches.
    active_plan = next((key for key, (name, days) in PLANS.items()
                        if days and name == usage.get("subscription_group_name")), None)
    if group is not None and active_plan:
        plan = active_plan
    elif group is not None and (plan == "paygo" or group != row["group_id"]):
        approved_plan = await state.synthos_db.fetchval("""
            SELECT decision_plan FROM public.synthos_requests
            WHERE webui_id=$1 AND email=$2 AND state='completed'
              AND decision_plan IN ('mini','plus','pro','ultra') AND receipt->>'group_id'=$3
            ORDER BY id DESC LIMIT 1
        """, webui_id, email, str(group))
        if approved_plan:
            plan = approved_plan
        else:
            plan = "subscription"
            plan_name = usage.get("subscription_group_name")
    expires_at = usage.get("expires_at") or (None if using_wallet else expiry)
    return ok(public_membership({
        **unavailable, "plan": plan, "billing_plan": plan, "plan_name": plan_name,
        "status": usage["status"], "windows": usage["windows"],
        "daily_unlimited": usage.get("daily_unlimited", False),
        "rpm_limit": usage.get("rpm_limit"), "concurrency_limit": usage.get("concurrency_limit"),
        "expires_at": expires_at, "remaining_days": days_remaining(expires_at),
    }))


def days_remaining(expires_at):
    if expires_at is None:
        return None
    seconds = (datetime.fromisoformat(expires_at) - datetime.now(timezone.utc)).total_seconds()
    return max(0, ceil(seconds / 86400))


@router.get("/admin/requests")
async def list_pending(request: Request):
    state = authenticate(request, "admin")
    async with state.synthos_db.acquire() as db:
        total = await db.fetchval("SELECT count(*) FROM public.synthos_requests WHERE state IN ('pending','applying','ready')")
        rows = await db.fetch(f"""
            SELECT {APPROVAL_FIELDS} FROM public.synthos_requests
            WHERE state IN ('pending','applying','ready') ORDER BY created_at, id LIMIT 100
        """)
        recent = await db.fetch("""
            SELECT id, email, decision_fx, updated_at AS approved_at
            FROM public.synthos_requests
            WHERE state='completed' AND kind='purchase' AND decision_fx IS NOT NULL
            ORDER BY updated_at DESC, id DESC LIMIT 15
        """)
        subscriptions = await db.fetch("""
            SELECT r.id, r.email, r.decision_plan AS plan, r.decision_months AS subscription_months,
                   r.receipt->>'expires_at' AS expires_at, r.updated_at AS approved_at, link.subscription_id,
                   link.revoked_at, coalesce(link.active AND link.latest AND link.revoked_at IS NULL, false) AS revocable
            FROM public.synthos_requests r
            LEFT JOIN public.synthos_subscription_links link ON link.request_id=r.id
            WHERE r.state='completed' AND r.decision_plan IN ('mini','plus','pro','ultra')
                AND r.receipt->>'expires_at' IS NOT NULL
            ORDER BY r.updated_at DESC, r.id DESC LIMIT 15
        """)
        ids = [f"request:{r['id']}:income" for group in (rows, recent, subscriptions) for r in group]
        times = await db.fetch("""
            SELECT entry_key,occurred_at,day_only FROM public.synthos_cash_current
            WHERE entry_key = ANY($1::text[])
        """, ids) if ids else []
    by_key = {r["entry_key"]: {"received_at": r["occurred_at"].isoformat(), "received_day_only": r["day_only"]}
              for r in times if r["occurred_at"] is not None}

    def stamp(row):
        return by_key.get(f"request:{row['id']}:income", {})

    history = [dict(row) | stamp(row) | {"decision_fx": json.loads(row["decision_fx"]),
                            "approved_at": row["approved_at"].isoformat()} for row in recent]
    return ok({"offers": SUBSCRIPTION_OFFERS,
               "requests": [safe_row(row, admin=True) | stamp(row) for row in rows], "count": total, "recent_paygo": history,
               "recent_subscriptions": [dict(row) | stamp(row) | {"approved_at": row["approved_at"].isoformat(),
                                         "revoked_at": row["revoked_at"].isoformat() if row["revoked_at"] else None}
                                        for row in subscriptions]})


# Keep email addresses and payment notes in the body, out of URLs and access logs.
@router.post("/admin/requests/history")
async def approval_history(query: HistoryQuery, request: Request):
    state = authenticate(request, "admin")
    page_size = 20
    search = query.search.strip().removeprefix("#")
    async with state.synthos_db.acquire() as db:
        # Count and page the same snapshot, even if a new approval arrives or the page is empty.
        # Legacy receipts can match several links. Use the same newest link as revocation.
        rows = await db.fetch("""
            WITH matches AS (
                SELECT id, coalesce(rejected_at, updated_at) AS decided_at
                FROM public.synthos_requests
                WHERE state IN ('completed', 'rejected') AND ($1 = 'all' OR state = $1)
                  AND ($2 = 'all' OR $2 = CASE WHEN kind = 'registration' THEN 'registration'
                                              WHEN coalesce(decision_plan, plan) = 'paygo' THEN 'paygo'
                                              ELSE 'subscription' END)
                  AND ($3 = '' OR strpos(lower(email), lower($3)) > 0 OR strpos(lower(display_name), lower($3)) > 0
                       OR strpos(lower(payment_note), lower($3)) > 0 OR strpos(lower(payment_code), lower($3)) > 0
                       OR strpos(id::text, $3) > 0)
            ), page AS (
                SELECT * FROM matches ORDER BY decided_at DESC, id DESC LIMIT $4 OFFSET $5
            )
            SELECT DISTINCT ON (p.decided_at, p.id)
                   totals.total, r.id, r.email, r.display_name, r.kind, r.plan, r.decision_plan, r.decision_months,
                   r.decision_credit::text, r.decision_fx, r.received_cny::text, cash.occurred_at AS received_at,
                   coalesce(cash.day_only, false) AS received_day_only, r.created_at, p.decided_at, r.state,
                   r.payment_code, r.payment_note, r.receipt->>'expires_at' AS expires_at, link.revoked_at,
                   coalesce(link.active AND link.latest AND link.revoked_at IS NULL, false) AS revocable
            FROM (SELECT count(*) AS total FROM matches) totals
            LEFT JOIN page p ON true
            LEFT JOIN public.synthos_requests r ON r.id = p.id
            LEFT JOIN public.synthos_subscription_links link ON link.request_id = p.id
            LEFT JOIN public.synthos_cash_current cash ON cash.entry_key = 'request:' || p.id::text || ':income'
            ORDER BY p.decided_at DESC, p.id DESC, link.subscription_id DESC
        """, query.state, query.kind, search, page_size, (query.page - 1) * page_size)
    records = []
    for row in rows:
        if row["id"] is None:
            continue
        record = dict(row)
        del record["total"]
        for field in ("created_at", "decided_at", "received_at", "revoked_at"):
            if record[field] is not None:
                record[field] = record[field].isoformat()
        fx = json.loads(row["decision_fx"]) if row["decision_fx"] else None
        record["decision_fx"] = {key: fx[key] for key in (
            "rate", "source", "published_at", "received_cny", "markup", "credit_usd", "face_cny"
        ) if key in fx} if isinstance(fx, dict) else None
        records.append(record)
    return ok({"records": records, "total": rows[0]["total"], "page": query.page, "page_size": page_size})


@router.get("/admin/requests/pricing")
async def current_pricing(request: Request):
    state = authenticate(request, "admin")
    rate = await rates.get(state.http)
    return ok({"default_markup": f"{PAYGO_MARKUP:.4f}", "quote": issue_quote(rate, state.synthos_admin)})


@router.put("/admin/requests/pricing")
async def set_pricing(data: DefaultPricing, request: Request):
    authenticate(request, "admin")
    if markup_value(data.markup) != PAYGO_MARKUP:
        raise HTTPException(400, "按量充值的定价倍率固定为 1.4")
    return ok({"default_markup": f"{PAYGO_MARKUP:.4f}"})


async def take_lock(db, email):
    if not await db.fetchval("SELECT pg_try_advisory_lock(hashtext('synthos approval'),hashtext($1))", email):
        raise HTTPException(409, "该账号正在处理，请稍后重试")


async def release_lock(db, email):
    await db.execute("SELECT pg_advisory_unlock(hashtext('synthos approval'),hashtext($1))", email)


async def redemption_nonce(db, request_id, secret):
    # Preserve the existing deterministic code for already-started requests.
    # The first committed value is shared by workers and survives service token rotation.
    candidate = hmac_new(secret.encode(), f"SynthOS #{request_id}".encode(), sha256).hexdigest()
    return await db.fetchval("""
        UPDATE public.synthos_requests SET provision_nonce=coalesce(provision_nonce,$2)
        WHERE id=$1 RETURNING provision_nonce
    """, request_id, candidate)


def payment_for(row, decision, secret):
    if decision.plan not in PLANS:
        raise HTTPException(400, "请选择有效套餐")
    if decision.plan != "paygo":
        if any(value is not None for value in (decision.credit, decision.markup, decision.quote_token)):
            raise HTTPException(400, "订阅套餐无需指定余额")
        return None, None
    if row["state"] == "pending":
        return settlement(decision, secret)

    if row["decision_fx"]:
        locked = json.loads(row["decision_fx"])
        cash = cash_amount(decision.received_cny)
        markup = markup_value(decision.markup) if decision.markup is not None else Decimal(locked["markup"])
        if cash != Decimal(locked["received_cny"]) or markup != Decimal(locked["markup"]):
            raise HTTPException(409, "该申请已锁定实收金额及倍率，请用原审批参数重试")
        return row["decision_credit"], locked

    # Preserve the exact USD amount for approvals started before CNY pricing was deployed.
    try:
        amount = Decimal(decision.credit or "")
    except InvalidOperation:
        amount = None
    if amount != row["decision_credit"] or row["decision_credit"] is None:
        raise HTTPException(409, "该申请已锁定原 USD 入账金额，请用原审批参数重试")
    return row["decision_credit"], None


def approval_funding(row, decision, fx):
    if decision.plan != "paygo":
        if row["funding_source"] == "paid" and decision.received_cny is None:
            return "paid", row["received_cny"]
        cash = cash_amount(decision.received_cny)
        if row["funding_source"] == "paid" and cash != row["received_cny"]:
            raise HTTPException(409, "订阅实收金额已锁定，请用原审批参数重试")
        return "paid", cash
    if row["funding_source"] == "paid":
        return "paid", row["received_cny"]
    if fx and (row["state"] == "pending" or Decimal(fx["received_cny"]) != TRIAL_FACE_CNY):
        return "paid", Decimal(fx["received_cny"])
    # Older USD-only and 10-CNY approvals need an explicit classification.
    return None, None


def reconciled_cash(row, source, raw):
    if source == "void":
        if raw not in (None, "") and not re.fullmatch(r"0+(?:\.0+)?", raw.strip()):
            raise HTTPException(400, "作废入账的实收金额必须为 0")
        return Decimal("0.00")
    if source == row.get("funding_source") == "paid" and raw is None:
        return row["received_cny"]
    amount = cash_amount(raw)
    if source == "paid":
        return amount
    if source != "trial" or row["decision_plan"] != "paygo" or amount != TRIAL_FACE_CNY:
        raise HTTPException(400, "试用金仅可核对为面额 10 元的按量入账")
    fx = json.loads(row["decision_fx"]) if row["decision_fx"] else {}
    if row["decision_credit"] is None or (fx and Decimal(fx.get("face_cny", fx["received_cny"])) != TRIAL_FACE_CNY):
        raise HTTPException(409, "原按量入账记录与 10 元试用金不符")
    return Decimal("0.00")


def subscription_term(row, decision):
    if decision.plan == "paygo":
        if decision.subscription_months is not None:
            raise HTTPException(400, "按量充值无需订阅月数")
        return None, 0
    if row["state"] == "pending":
        term = SUBSCRIPTION_OFFERS[decision.plan]["months"]
        months = decision.subscription_months or term
        if decision.plan == "ultra" and months != term:
            raise HTTPException(400, "Ultra 为年付套餐，每次审批固定开通 12 个服务月（360 天）")
    else:
        months = row["decision_months"]
        if decision.subscription_months is not None and decision.subscription_months != months:
            raise HTTPException(409, "订阅月数已锁定，请使用原审批参数重试")
        if months is None:
            # In-flight approvals may already have redeemed the old duration.
            return None, 365 if decision.plan == "ultra" else PLANS[decision.plan][1]
    return months, months * MONTH_DAYS


def check_subscription_group(plan, group):
    offer = SUBSCRIPTION_OFFERS.get(plan)
    if offer is None:
        return
    expected = {f"{period}_limit_usd": offer[period] for period in ("daily", "weekly", "monthly")}
    expected.update(name=PLANS[plan][0], rpm_limit=offer["rpm"], rate_multiplier=1,
                    subscription_type="subscription", platform="openai", is_exclusive=True)
    if any(key not in group or group[key] != value for key, value in expected.items()):
        raise HTTPException(409, "套餐分组、额度或限速与发布配置不一致，请先核对分组")


class APIs:
    def __init__(self, state, authorization):
        if not authorization.startswith("Bearer "):
            raise HTTPException(401, "请使用 Sub2API 管理员会话审批")
        self.state = state
        self.headers = {"Authorization": authorization}

    async def call(self, target, method, path, *, params=None, data=None, idem=None):
        state = self.state
        if target == "web":
            url, headers = WEBUI, {"X-SynthOS-Service": state.synthos_web}
        else:
            url, headers = state.upstream, {**self.headers, "X-SynthOS-Service": state.synthos_admin}
        if idem:
            headers["Idempotency-Key"] = idem
        try:
            response = await state.http.request(method, url + path, headers=headers, params=params, json=data, timeout=8)
            result = response.json()
        except (httpx.HTTPError, ValueError):
            raise HTTPException(502, "开通服务暂不可用，请使用相同参数重试") from None
        if target == "web" and response.status_code == 409:
            raise HTTPException(409, "SynthOS 邮箱不唯一或账号已变化，请核对账号") from None
        if not response.is_success or target != "web" and result.get("code") != 0:
            raise HTTPException(409, f"开通步骤失败（{path.split('/')[-1]}，HTTP {response.status_code}）。请核对后以相同参数重试")
        return result if target == "web" else result["data"]

    async def all_items(self, path, **filters):
        items = []
        for page in range(1, 101):
            response = await self.call("sub", "GET", path, params={"page": page, "page_size": 100, **filters})
            items.extend(response["items"])
            if len(items) >= response["total"]:
                return items
            if not response["items"]:
                break
        raise HTTPException(409, "无法完整核对 Sub2API 记录")

    async def web_identity(self, row):
        return await self.call("web", "GET", f"/api/v1/synthos/internal/identity/{row['webui_id']}",
                               params={"email": row["email"]})

    async def sync_web(self, row, action, *, reason=None):
        data = {"user_id": str(row["webui_id"]), "email": row["email"]}
        if reason:
            data["reason"] = reason
        return await self.call("web", "POST", f"/api/v1/synthos/internal/{action}",
                               data=data)

    async def existing_user(self, row):
        existing = [u for u in await self.all_items("/api/v1/admin/users", search=row["email"])
                    if canonical(u["email"]) == row["email"]]
        if not existing:
            return None
        if len(existing) == 1 and existing[0]["status"] == "active" and existing[0]["role"] in ("user", "test"):
            return existing[0]
        raise HTTPException(409, "Sub2API 邮箱重复，或对应账号已停用／为管理员")

    async def base_user(self, row):
        existing = await self.existing_user(row)
        if existing is None:
            defaults = await self.call("sub", "GET", "/api/v1/admin/settings")
            return await self.call("sub", "POST", "/api/v1/admin/users", data={
                "email": row["email"], "username": row["display_name"][:64], "password": token_urlsafe(32),
                "role": "user", "balance": 0, "restrict_public_groups": True, "allowed_groups": [],
                "concurrency": defaults["default_concurrency"], "skip_default_entitlements": True,
            })
        return existing

    async def plan_group(self, plan):
        group_name, days = PLANS[plan]
        groups = await self.call("sub", "GET", "/api/v1/admin/groups/all")
        matches = [g for g in groups if g["name"] == group_name and g["platform"] == "openai"]
        if len(matches) != 1 or matches[0]["subscription_type"] != ("subscription" if days else "standard"):
            raise HTTPException(409, "目标分组缺失或计费类型不匹配")
        return matches[0]["id"]

    async def subscriptions(self, uid):
        return await self.call("sub", "GET", f"/api/v1/admin/users/{uid}/subscriptions")

    async def renewal_key(self, db, row, uid, group_id, keys):
        previous = await db.fetchrow("""
            SELECT id, receipt->>'api_key_id' AS key_id,
                   receipt->>'key_request_id' AS key_request_id
            FROM public.synthos_requests r
            WHERE webui_id=$1 AND email=$2 AND state='completed'
                AND decision_plan IN ('mini','plus','pro','ultra')
                AND receipt->>'user_id'=$3 AND receipt->>'group_id'=$4
                AND NOT EXISTS (SELECT 1 FROM public.synthos_subscription_links link
                    WHERE link.request_id=r.id AND link.revoked_at IS NOT NULL)
            ORDER BY id DESC LIMIT 1
        """, row["webui_id"], row["email"], str(uid), str(group_id))
        if not previous:
            return None, row["id"]
        origin = int(previous["key_request_id"] or previous["id"])
        original = next((key for key in keys if str(key["id"]) == previous["key_id"]), None)
        if (original is None or original["name"] != f"SynthOS #{origin}"
                or original["group_id"] != group_id or original["status"] not in ("active", "expired")):
            raise HTTPException(409, "原续费密钥已被禁用、撤销或变更，请先核对该密钥")
        return original, origin

    async def provision(self, db, row, plan, credit, fx, months, days, *, user=None):
        group_id = await self.plan_group(plan)
        group = await self.call("sub", "GET", f"/api/v1/admin/groups/{group_id}")
        if group["status"] != "active" or not group.get("active_account_count"):
            raise HTTPException(409, "目标分组未启用或没有启用的上游账号")
        check_subscription_group(plan, group)
        user = user or await self.base_user(row)
        uid = user["id"]
        order = f"SynthOS #{row['id']}"
        keys = await self.all_items(f"/api/v1/admin/users/{uid}/api-keys")
        found = [key for key in keys if key["name"] == order]
        if len(found) > 1:
            raise HTTPException(409, "同一申请发现多枚 Key，请人工核对")
        key, key_request_id = (found[0] if found else None), row["id"]
        if days and not key:
            key, key_request_id = await self.renewal_key(db, row, uid, group_id, keys)
        if not days and user.get("restrict_public_groups") and group_id not in (user.get("allowed_groups") or []):
            await self.call("sub", "PUT", f"/api/v1/admin/users/{uid}",
                            data={"allowed_groups": sorted({*(user.get("allowed_groups") or []), group_id})})

        # The unique Sub2API redemption code journals one balance credit or
        # subscription extension, even across timeouts or worker crashes.
        notes = order
        if months is not None:
            notes += f" | subscription {months} month(s), {days} days"
        elif fx:
            denomination = "trial CNY " + fx["face_cny"] if "face_cny" in fx else "CNY " + fx["received_cny"]
            notes += (f" | {denomination} | USD 1 = CNY {fx['rate']} ({fx['source']})"
                      f" | markup {fx['markup']} | credit USD {fx['credit_usd']}")
        nonce = await redemption_nonce(db, row["id"], self.state.synthos_admin)
        grant = await self.call("sub", "POST", "/api/v1/admin/redeem-codes/create-and-redeem", idem=nonce,
                                data={"code": "SO-" + nonce[:29], "type": "subscription" if days else "balance",
                                      "value": 1 if days else float(credit), "user_id": uid, "notes": notes,
                                      **({"group_id": group_id, "validity_days": days} if days else {})})
        redemption = grant["redeem_code"]
        if (redemption.get("used_by") != uid or not redemption.get("used_at")
                or redemption.get("type") != ("subscription" if days else "balance")
                or (not days and Decimal(str(redemption["value"])) != credit)):
            raise HTTPException(409, "未能核对套餐入账结果")
        # A wallet grant can be spent with an existing key before issuing the new one.
        # Journal the original redemption time even when a later step needs a retry.
        await db.execute("""
            UPDATE public.synthos_requests SET funded_user_id=$2, funded_at=$3, funded_credit_usd=$4
            WHERE id=$1
        """, row["id"], uid, datetime.fromisoformat(redemption["used_at"]), credit)
        expires = None
        subscription_id = None
        if days:
            records = await self.subscriptions(uid)
            current = [s for s in records if s["group_id"] == group_id and s["status"] == "active"]
            if len(current) != 1:
                raise HTTPException(409, "未能核对有效订阅")
            expires = current[0]["expires_at"]
            subscription_id = current[0]["id"]

        issued = await self.call("sub", "POST", "/api/v1/admin/synthos-requests/issue-key",
                              data={"request_id": row["id"], "user_id": uid, "group_id": group_id,
                                    "key_id": key["id"] if key else 0, "expires_at": expires,
                                    "key_request_id": key_request_id})
        return {"user_id": uid, "group_id": group_id, "api_key_id": issued["id"], "plan": plan,
                "expires_at": expires, "key_request_id": key_request_id, "subscription_id": subscription_id,
                "redeemed_at": redemption["used_at"]}


@router.post("/admin/requests/{request_id}/preview")
async def preview_subscription(request_id: int, decision: Decision, request: Request):
    state = authenticate(request, "admin")
    if decision.plan not in PLANS or decision.plan == "paygo":
        raise HTTPException(400, "请选择订阅套餐")
    row = await state.synthos_db.fetchrow(
        f"SELECT {APPROVAL_FIELDS} FROM public.synthos_requests WHERE id=$1", request_id)
    if not row or row["kind"] != "purchase":
        raise HTTPException(404, "套餐申请不存在")
    if row["state"] == "rejected":
        raise HTTPException(409, "申请已驳回，请刷新列表")
    if row["state"] != "pending":
        raise HTTPException(409, "审批已开始，最终到期时间将在审批完成后显示")
    api = APIs(state, request.headers.get("authorization", ""))
    _, days = subscription_term(row, decision)
    group_id = await api.plan_group(decision.plan)
    check_subscription_group(decision.plan, await api.call("sub", "GET", f"/api/v1/admin/groups/{group_id}"))
    user = await api.existing_user(row)
    records = await api.subscriptions(user["id"]) if user else []
    base = now = datetime.now(timezone.utc)
    for sub in records:
        if sub["group_id"] == group_id:
            base = max(now, datetime.fromisoformat(sub["expires_at"]))
            break
    return ok({"expires_at": min(base + timedelta(days=days), MAX_EXPIRY).isoformat(),
               "extends_existing": base > now})


@router.post("/admin/requests/{request_id}/approve")
async def approve(request_id: int, decision: Decision, request: Request):
    state = authenticate(request, "admin")
    try:
        api = APIs(state, request.headers.get("authorization", ""))
        async with state.synthos_db.acquire() as db:
            row = await db.fetchrow(f"SELECT {APPROVAL_FIELDS} FROM public.synthos_requests WHERE id=$1", request_id)
            if not row:
                raise HTTPException(404, "申请不存在")
            email = row["email"]
            await take_lock(db, email)
            try:
                row = await db.fetchrow(f"SELECT {APPROVAL_FIELDS} FROM public.synthos_requests WHERE id=$1", request_id)
                if row["state"] == "rejected":
                    raise HTTPException(409, "申请已驳回，不能继续审批")
                if row["state"] == "completed":
                    return ok(safe_row(row, admin=True))
                registration = row["kind"] == "registration"
                user = None
                if registration:
                    if any(value is not None for value in (decision.plan, decision.credit, decision.received_cny,
                                                           decision.markup, decision.quote_token, decision.subscription_months,
                                                           decision.received_at)):
                        raise HTTPException(400, "注册审批自动发放 10 元试用金")
                    await api.web_identity(row)
                    plan, months, days = "paygo", None, 0
                    if row["funding_source"] == "trial":
                        credit, fx = row["decision_credit"], json.loads(row["decision_fx"])
                    else:
                        credit, fx = trial_settlement(await rates.get(state.http))
                    if row["state"] != "ready" or row["funding_source"] is None:
                        user = await api.base_user(row)
                        expected_uid = row["funded_user_id"]
                        if expected_uid and user["id"] != expected_uid:
                            raise HTTPException(409, "注册试用金已绑定其他账号")
                    if row["funding_source"] is None:
                        # Reserve the identity and quote before invoking the redeem API.
                        # This includes a legacy activation that had not yet completed.
                        try:
                            row = await db.fetchrow(f"""
                                UPDATE public.synthos_requests SET state='applying', decision_plan='paygo',
                                    decision_credit=$2, decision_fx=$3::jsonb, funding_source='trial',
                                    received_cny=0, funded_user_id=$4, updated_at=now()
                                WHERE id=$1 RETURNING {APPROVAL_FIELDS}
                            """, request_id, credit, json.dumps(fx), user["id"])
                        except asyncpg.UniqueViolationError:
                            raise HTTPException(409, "该账号已有注册试用金记录，请核对账号后处理") from None
                else:
                    plan = decision.plan
                    if row["state"] != "pending" and row["decision_plan"] != plan:
                        raise HTTPException(409, "该申请已进入开通过程，请使用原审批参数重试")
                    credit, fx = payment_for(row, decision, state.synthos_admin)
                    months, days = subscription_term(row, decision)
                    source, cash = approval_funding(row, decision, fx)
                    identity = await api.web_identity(row)
                    if identity["role"] != "user":
                        raise HTTPException(409, "该用户仍在等待注册审批，请先批准注册")
                    if row["state"] == "pending":
                        if plan in SUBSCRIPTION_OFFERS:
                            group_id = await api.plan_group(plan)
                            check_subscription_group(plan, await api.call("sub", "GET", f"/api/v1/admin/groups/{group_id}"))
                        # Reserve the payment date together with the original decision.
                        # A resumed approval must never move the date or issue a second receipt.
                        async with db.transaction():
                            if decision.received_at is not None:
                                await set_receipt_time(db, request_id, "income", validate_time(decision.received_at),
                                                       trusted_actor(request), only_if_missing=True)
                            await db.execute("""
                                UPDATE public.synthos_requests SET state='applying',decision_plan=$2,
                                    decision_credit=$3,decision_fx=$4::jsonb,decision_months=$5,
                                    funding_source=$6,received_cny=$7,updated_at=now() WHERE id=$1
                            """, request_id, plan, credit, json.dumps(fx) if fx else None, months, source, cash)
                    elif row["funding_source"] is None and source:
                        await db.execute("""
                            UPDATE public.synthos_requests SET funding_source=$2,received_cny=$3 WHERE id=$1
                        """, request_id, source, cash)
                if row["state"] != "ready":
                    receipt = await api.provision(db, row, plan, credit, fx, months, days, user=user)
                    async with db.transaction():
                        await db.execute("""
                            INSERT INTO public.synthos_memberships AS existing
                                (webui_id,email,user_id,group_id,api_key_id,request_id,plan)
                            VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(webui_id) DO UPDATE SET email=excluded.email,
                            user_id=excluded.user_id,group_id=excluded.group_id,api_key_id=excluded.api_key_id,
                            request_id=excluded.request_id,plan=excluded.plan,updated_at=now()
                            WHERE excluded.plan <> 'paygo' OR NOT EXISTS (
                                SELECT 1 FROM public.synthos_subscription_links link
                                WHERE link.webui_id=existing.webui_id AND link.email=existing.email
                                    AND link.user_id=existing.user_id AND link.group_id=existing.group_id
                                    AND link.api_key_id=existing.api_key_id AND link.active AND link.revoked_at IS NULL
                            )
                        """, row["webui_id"], email, receipt["user_id"], receipt["group_id"], receipt["api_key_id"],
                                         request_id, plan)
                        await db.execute("""
                            UPDATE public.synthos_requests SET state='ready',receipt=$2::jsonb,updated_at=now()
                            WHERE id=$1
                        """, request_id, json.dumps(receipt))
                if registration:
                    await api.sync_web(row, "activate")
                row = await complete_request(db, request_id)
                await state.keys.invalidate(email, row["webui_id"])
                await state.keys.invalidate(email, None)
                if registration:
                    return ok(safe_row(row, admin=True))
                try:
                    await api.sync_web(row, "entitlement-updated",
                                       reason="topup" if decision.plan == "paygo" else None)
                except HTTPException:
                    log.warning("Unable to notify SynthOS of approved purchase %d", request_id)
                return ok(safe_row(row, admin=True))
            finally:
                await release_lock(db, email)
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.status_code, "message": exc.detail})
    except (asyncpg.PostgresError, KeyError, ValueError, TypeError):
        return JSONResponse(status_code=503, content={"code": 503, "message": "审批未完成，请用原参数重试。"})


async def complete_request(db, request_id):
    return await db.fetchrow(f"""UPDATE public.synthos_requests SET state='completed',updated_at=now()
                              WHERE id=$1 RETURNING {APPROVAL_FIELDS}""", request_id)


def trusted_actor(request):
    actors = request.headers.getlist("x-synthos-actor-id")
    if len(actors) != 1 or not actors[0].isascii() or not actors[0].isdecimal() or len(actors[0]) > 19:
        raise HTTPException(403, "缺少可信的管理员身份")
    actor = int(actors[0])
    if not 0 < actor < 2**63:
        raise HTTPException(403, "缺少可信的管理员身份")
    return actor


@router.post("/admin/requests/{request_id}/reject")
async def reject_purchase(request_id: int, data: Rejection, request: Request):
    state = authenticate(request, "admin")
    actor = trusted_actor(request)
    if not 0 < request_id < 2**63:
        raise HTTPException(400, "申请编号无效")
    try:
        async with state.synthos_db.acquire() as db:
            email = await db.fetchval("SELECT email FROM public.synthos_requests WHERE id=$1", request_id)
            if email is None:
                raise HTTPException(404, "申请不存在")
            await take_lock(db, email)
            try:
                async with db.transaction():
                    row = await db.fetchrow("""
                        SELECT kind,state,payment_code,payment_note,rejected_at
                        FROM public.synthos_requests WHERE id=$1 AND email=$2 FOR UPDATE
                    """, request_id, email)
                    if not row or row["kind"] != "purchase" or row["state"] not in ("pending", "rejected"):
                        raise HTTPException(409, "仅未处理的充值或订阅申请可以驳回")
                    if row["payment_code"] != data.payment_code or row["payment_note"] != data.payment_note:
                        raise HTTPException(409, "付款信息已变化，请刷新后重新核对")
                    stamp = row["rejected_at"]
                    if row["state"] == "pending":
                        stamp = await db.fetchval("""
                            UPDATE public.synthos_requests
                               SET state='rejected',rejected_at=now(),rejected_by=$2,updated_at=now()
                             WHERE id=$1 AND kind='purchase' AND state='pending'
                               AND decision_plan IS NULL AND decision_credit IS NULL AND decision_fx IS NULL
                               AND decision_months IS NULL AND receipt IS NULL AND provision_nonce IS NULL
                               AND funded_at IS NULL AND funded_user_id IS NULL AND funded_credit_usd IS NULL
                               AND funding_source IS NULL AND received_cny IS NULL AND refunded_cny IS NULL
                               AND service_months IS NULL AND reconciled_at IS NULL
                               AND NOT EXISTS (SELECT FROM public.synthos_cash_current
                                    WHERE entry_key IN ('request:'||$1::bigint::text||':income','request:'||$1::bigint::text||':refund'))
                             RETURNING rejected_at
                        """, request_id, actor)
                        if stamp is None:
                            raise HTTPException(409, "申请已有处理或收款记录，不能驳回")
            finally:
                await release_lock(db, email)
        return ok({"id": request_id, "state": "rejected", "rejected_at": stamp.isoformat()})
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.status_code, "message": exc.detail})
    except asyncpg.PostgresError:
        return JSONResponse(status_code=503, content={"code": 503, "message": "驳回状态暂时无法确认，请刷新后核对。"})


@router.put("/admin/requests/profit/receipts/{request_id}")
async def reconcile_receipt(request_id: int, data: Reconciliation, request: Request):
    state = authenticate(request, "admin")
    actor = trusted_actor(request)
    if not 0 < request_id < 2**63:
        raise HTTPException(400, "申请编号无效")
    try:
        async with state.synthos_db.acquire() as db, db.transaction():
            row = await db.fetchrow("""
                SELECT id, decision_plan, decision_credit, decision_fx, funding_source, received_cny,
                       refunded_cny, refunded_at, refunded_by, service_months
                FROM public.synthos_requests WHERE id=$1 AND kind='purchase' AND state='completed'
                FOR UPDATE
            """, request_id)
            if not row:
                raise HTTPException(404, "未找到已完成的套餐申请")
            current_source = row["funding_source"]
            service_months = row["service_months"]
            if data.service_months is not None:
                if row["decision_plan"] in (None, "paygo") or data.source != "paid":
                    raise HTTPException(400, "仅订阅类真实收款可设置服务月数")
                if not 1 <= data.service_months <= 1216:
                    raise HTTPException(400, "服务月数须为 1 到 1216")
                service_months = data.service_months
            if data.refunded_cny is not None and data.source != "paid":
                raise HTTPException(400, "仅真实收款可登记退款")
            if current_source in ("paid", "trial") and current_source != data.source:
                raise HTTPException(409, "此笔入账已核对，请刷新记录")
            cash = reconciled_cash(row, data.source, data.received_cny)
            if current_source in ("paid", "trial") and row["received_cny"] != cash:
                raise HTTPException(409, "此笔入账已核对，请刷新记录")

            refund = row["refunded_cny"]
            if data.refunded_cny is not None:
                refund = None if data.refunded_cny in ("", "0") else cash_amount(data.refunded_cny)
                if refund is not None and refund > cash:
                    raise HTTPException(400, "退款金额不能超过实收金额")
                if refund is not None and refund >= Decimal("10000000000"):
                    raise HTTPException(400, "退款金额超出可登记范围")

            if data.received_at is not None:
                if data.source != "paid":
                    raise HTTPException(400, "仅真实收款可登记到账时间")
                await set_receipt_time(db, request_id, "income", data.received_at, actor,
                                       only_if_missing=True, day_only=data.day_only)
            if data.refund_at is not None:
                if refund is None or data.refunded_cny is None:
                    raise HTTPException(400, "请先填写实际退款金额")
                await set_receipt_time(db, request_id, "refund", data.refund_at, actor,
                                       only_if_missing=True, day_only=data.day_only)
            elif row["refunded_cny"] is not None and refund is None:
                await set_receipt_time(db, request_id, "refund", None, actor)
            if current_source != data.source:
                await db.execute("""
                    UPDATE public.synthos_requests SET funding_source=$2,received_cny=$3,
                        reconciled_at=now(),reconciled_by=$4 WHERE id=$1
                """, request_id, data.source, cash, actor)
            if refund != row["refunded_cny"]:
                await db.execute("""
                    UPDATE public.synthos_requests SET refunded_cny=$2,
                        refunded_at=CASE WHEN $2::numeric IS NOT NULL THEN coalesce(refunded_at,now()) END,
                        refunded_by=$3 WHERE id=$1
                """, request_id, refund, actor if refund is not None else None)
            if service_months != row["service_months"]:
                await db.execute("""
                    UPDATE public.synthos_requests SET service_months=$2 WHERE id=$1
                """, request_id, service_months)
        return ok({"id": request_id, "source": data.source, "received_cny": f"{cash:.2f}",
                   "refunded_cny": f"{refund:.2f}" if refund is not None else None,
                   "service_months": service_months})
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.status_code, "message": exc.detail})


@router.post("/admin/requests/{request_id}/revoke")
async def revoke_request(request_id: int, request: Request):
    return await revoke_subscription(request, request_id=request_id)


@router.post("/admin/subscriptions/{subscription_id}/revoke")
async def revoke_native_subscription(subscription_id: int, request: Request):
    return await revoke_subscription(request, subscription_id=subscription_id)


async def revoke_subscription(request, *, request_id=None, subscription_id=None):
    try:
        state = authenticate(request, "admin")
        api = APIs(state, request.headers.get("authorization", ""))
        actor = trusted_actor(request)
        if not 0 < (request_id or subscription_id or 0) < 2**63:
            raise HTTPException(400, "订阅编号无效")
        payload = json.loads(await state.synthos_db.fetchval(
            "SELECT public.synthos_revoke_subscription($1,$2,$3)", request_id, subscription_id, actor))
        outcome = payload.pop("state")
        if outcome == "unmanaged":
            return JSONResponse(status_code=404, content={
                "code": 404, "reason": "SYNTHOS_SUBSCRIPTION_UNMANAGED", "message": "该订阅由 Sub2API 直接管理"})
        if outcome == "missing":
            raise HTTPException(404, "未找到关联的订阅")
        if outcome == "forbidden":
            raise HTTPException(403, "仅有效的 Sub2API 管理员可收回订阅")
        if outcome == "busy":
            raise HTTPException(409, "该账号正在处理，请稍后重试")
        if outcome != "revoked":
            raise HTTPException(409, "订阅已变更，请刷新后选择当前记录")
        webui_id, email = UUID(payload.pop("webui_id")), payload.pop("email")
        await state.keys.invalidate(email, webui_id)
        await state.keys.invalidate(email, None)
        try:
            await api.sync_web({"webui_id": webui_id, "email": email}, "entitlement-updated", reason="cancelled")
        except HTTPException:
            log.warning("Unable to notify SynthOS of revoked subscription %d", payload["subscription_id"])
        return ok(payload)
    except HTTPException as exc:
        return JSONResponse(status_code=exc.status_code, content={"code": exc.status_code, "message": exc.detail})
    except (asyncpg.PostgresError, OSError, TimeoutError, KeyError, ValueError, TypeError):
        log.warning("Unable to complete subscription revocation request=%s subscription=%s", request_id, subscription_id)
        return JSONResponse(status_code=503, content={"code": 503, "message": "未能确认撤销结果，请用相同记录重试。"})
