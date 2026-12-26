"""PKCE desktop sessions, entitlement grant resolution, and desktop rate limiting."""

import asyncio
from base64 import urlsafe_b64encode
from collections import OrderedDict
from hashlib import sha256
from ipaddress import ip_address
import json
import logging
import re
from secrets import compare_digest, token_urlsafe
from time import monotonic, time
from uuid import UUID

from anyio import CancelScope
import asyncpg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
import httpx
from redis.exceptions import RedisError, WatchError

from usage_display import number, percent_fields, subscription_percent_from_usage

log = logging.getLogger("uvicorn.error").getChild(__name__)
router = APIRouter(prefix="/internal/synthos/desktop")

KEY_PREFIX = "synthos:desktop:v1:"
ACCESS_SECONDS = 1800
REFRESH_SECONDS = 2592000
CODE_SECONDS = 60
MAX_SESSIONS = 5
DESKTOP_MAX_CONCURRENCY = 2
DESKTOP_MAX_RPM = 20
CONCURRENCY_LEASE_SECONDS = 360
DESKTOP_KEY_LOOKUP = "SELECT * FROM public.synthos_desktop_grant_for_web($1::uuid,$2::text)"
ACCESS_TOKEN = re.compile(r"sdt-[A-Za-z0-9_-]{43}")
REFRESH_TOKEN = re.compile(r"sdr-[A-Za-z0-9_-]{43}")
CODE = re.compile(r"sdc-[A-Za-z0-9_-]{43}")
STATE = re.compile(r"[A-Za-z0-9_-]{16,128}")
CHALLENGE = re.compile(r"[A-Za-z0-9_-]{43}")
VERIFIER = re.compile(r"[A-Za-z0-9._~-]{43,128}")
REDIRECT = re.compile(
    r"http://127\.0\.0\.1:(102[4-9]|10[3-9]\d|1[1-9]\d{2}|[2-9]\d{3}|"
    r"[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])/callback",
    re.ASCII,
)
DEVELOPER_DISABLED = "桌面端仅支持有效付费订阅（Mini / Plus / Pro / Ultra）或按量余额账号，请先在网页端开通套餐或充值后再登录。"
TRIAL_DISABLED = "免费试用账号暂不支持登录 SynthOS Desktop，请先在网页端开通付费订阅或充值按量余额后再登录。"
INVALID_DESKTOP_TOKEN = "桌面端登录已失效，请重新登录。"
STORE_ERRORS = (RedisError, asyncpg.PostgresError, OSError, TimeoutError)
ERROR_PASSTHROUGH_HEADERS = ("retry-after", "x-request-id", "x-client-request-id")


def error(status: int, message: str, code: str, *, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse(
        {"error": {"message": message, "type": code, "code": code}},
        status_code=status,
        headers=headers,
    )


def single_header(request: Request, name: str) -> str:
    values = request.headers.getlist(name)
    return values[0] if len(values) == 1 else ""


def enabled(grant):
    return bool(grant and grant.get("enabled") and grant.get("api_key"))


def denied_message(grant) -> str:
    if grant and grant.get("deny_reason") == "trial_only":
        return TRIAL_DISABLED
    return DEVELOPER_DISABLED


def digest(token):
    return sha256(token.encode("ascii")).hexdigest()


def token_key(kind, token):
    return KEY_PREFIX + kind + ":" + digest(token)


def session_key(sid):
    return KEY_PREFIX + "session:" + sid


def user_key(webui_id):
    return KEY_PREFIX + "user:" + webui_id


def token_index(sid):
    return KEY_PREFIX + "session_tokens:" + sid


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def audit(event, session, ip):
    log.info("desktop_auth event=%s webui_id=%s ip=%s", event,
             session["webui_id"] if session else "-", ip)


class DeveloperDisabled(Exception):
    def __init__(self, message: str = DEVELOPER_DISABLED):
        super().__init__(message)
        self.message = message


class DesktopSlot:
    def __init__(self, store, key: str, member: str):
        self.store = store
        self.key = key
        self.member = member
        self._released = False

    async def release(self):
        if self._released:
            return
        self._released = True
        with CancelScope(shield=True):
            try:
                await self.store.release_slot(self.key, self.member)
            except RedisError:
                log.warning("Unable to release desktop concurrency slot; lease will expire")


class DesktopGrantCache:
    def __init__(self, pool, entitlement_pool=None, capacity=4096):
        self.pool = pool
        self.entitlement_pool = entitlement_pool
        self.capacity = capacity
        self.items = OrderedDict()
        self.locks = [asyncio.Lock() for _ in range(32)]

    async def lookup(self, session, *, fresh=False):
        identity = (UUID(session["webui_id"]), session["email"])
        async with self.locks[hash(identity) % len(self.locks)]:
            cached = self.items.get(identity)
            if not fresh and cached and monotonic() < cached[1]:
                self.items.move_to_end(identity)
                return cached[0]
            started = monotonic()
            record = await self.pool.fetchrow(DESKTOP_KEY_LOOKUP, *identity)
            if (
                record is not None
                and record.get("native_subscription_id") is not None
                and self.entitlement_pool is not None
            ):
                await self.entitlement_pool.execute(
                    "SELECT public.synthos_ensure_native_subscription_key($1, $2)", *identity
                )
                record = await self.pool.fetchrow(DESKTOP_KEY_LOOKUP, *identity)
            grant = dict(record) if record is not None else None
            self.items[identity] = (grant, started + 15)
            self.items.move_to_end(identity)
            if len(self.items) > self.capacity:
                self.items.popitem(last=False)
            return grant

    async def require(self, session):
        grant = await self.lookup(session, fresh=True)
        if not enabled(grant):
            raise DeveloperDisabled(denied_message(grant))
        return grant


class DesktopStore:
    def __init__(self, redis):
        self.redis = redis

    async def rate_allowed(self, scope, identity, limit):
        key = KEY_PREFIX + "rate:" + scope + ":" + identity
        async with self.redis.pipeline(transaction=True) as pipe:
            pipe.incr(key)
            pipe.expire(key, 60, nx=True)
            count, _ = await pipe.execute()
        return count <= limit

    async def model_rate_allowed(self, user_id, limit=DESKTOP_MAX_RPM):
        effective = min(DESKTOP_MAX_RPM, limit) if isinstance(limit, int) and limit > 0 else DESKTOP_MAX_RPM
        key = KEY_PREFIX + "rate:model_rpm:" + str(user_id)
        async with self.redis.pipeline(transaction=True) as pipe:
            pipe.incr(key)
            pipe.expire(key, 60, nx=True)
            pipe.ttl(key)
            count, _, ttl_value = await pipe.execute()
        retry_after = ttl_value if isinstance(ttl_value, int) and ttl_value > 0 else 60
        return count <= effective, retry_after

    async def acquire_slot(self, user_id, limit=DESKTOP_MAX_CONCURRENCY):
        effective = (
            min(DESKTOP_MAX_CONCURRENCY, limit)
            if isinstance(limit, int) and limit > 0
            else DESKTOP_MAX_CONCURRENCY
        )
        key = KEY_PREFIX + "conc:" + str(user_id)
        member = token_urlsafe(16)
        while True:
            try:
                async with self.redis.pipeline(transaction=True) as pipe:
                    await pipe.watch(key)
                    now = time()
                    entries = await pipe.zrange(key, 0, -1, withscores=True)
                    active = sum(1 for _, score in entries if score > now)
                    if active >= effective:
                        return None
                    pipe.multi()
                    pipe.zremrangebyscore(key, "-inf", now)
                    pipe.zadd(key, {member: now + CONCURRENCY_LEASE_SECONDS})
                    pipe.expire(key, CONCURRENCY_LEASE_SECONDS)
                    await pipe.execute()
                return DesktopSlot(self, key, member)
            except WatchError:
                continue

    async def release_slot(self, key: str, member: str):
        await self.redis.zrem(key, member)

    async def authorize(self, identity, challenge, redirect_uri, ip):
        code = "sdc-" + token_urlsafe(32)
        record = dict(identity, code_challenge=challenge, redirect_uri=redirect_uri)
        await self.redis.set(token_key("code", code), json.dumps(record), ex=CODE_SECONDS)
        audit("authorize", identity, ip)
        return code

    async def access_session(self, token):
        if not matches(ACCESS_TOKEN, token):
            return None
        sid = await self.redis.get(token_key("access", token))
        if sid:
            record = await self.redis.get(session_key(sid))
            if record:
                return json.loads(record)
        return None

    def _tokens(self, pipe, sid, session):
        access = "sdt-" + token_urlsafe(32)
        refresh = "sdr-" + token_urlsafe(32)
        access_key = token_key("access", access)
        refresh_key = token_key("refresh", refresh)
        now = time()
        pipe.set(session_key(sid), json.dumps(session), ex=REFRESH_SECONDS)
        pipe.set(access_key, sid, ex=ACCESS_SECONDS)
        pipe.set(refresh_key, sid, ex=REFRESH_SECONDS)
        pipe.zremrangebyscore(token_index(sid), "-inf", now)
        pipe.zadd(token_index(sid), {access_key: now + ACCESS_SECONDS, refresh_key: now + REFRESH_SECONDS})
        pipe.expire(token_index(sid), REFRESH_SECONDS)
        pipe.sadd(user_key(session["webui_id"]), sid)
        pipe.expire(user_key(session["webui_id"]), REFRESH_SECONDS)
        return {"access_token": access, "token_type": "Bearer", "expires_in": ACCESS_SECONDS,
                "refresh_token": refresh, "refresh_expires_in": REFRESH_SECONDS, "email": session["email"]}

    @staticmethod
    def _delete_session(pipe, sid, session, token_keys):
        pipe.delete(session_key(sid), token_index(sid), *token_keys)
        pipe.srem(user_key(session["webui_id"]), sid)

    async def exchange_code(self, code, verifier, redirect_uri, ip, grants):
        if not matches(CODE, code) or not matches(VERIFIER, verifier) or not matches(REDIRECT, redirect_uri):
            return None
        key = token_key("code", code)
        challenge = urlsafe_b64encode(sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
        while True:
            try:
                async with self.redis.pipeline(transaction=True) as pipe:
                    await pipe.watch(key)
                    record = await pipe.get(key)
                    if not record:
                        return None
                    code_record = json.loads(record)
                    if (not compare_digest(code_record["code_challenge"], challenge)
                            or code_record["redirect_uri"] != redirect_uri):
                        return None
                    session = {"webui_id": code_record["webui_id"], "email": code_record["email"],
                               "last_ip": ip}
                    await grants.require(session)
                    user = user_key(session["webui_id"])
                    await pipe.watch(user)
                    members = await pipe.smembers(user)
                    if members:
                        await pipe.watch(*(session_key(sid) for sid in members))
                    active, expired = [], []
                    for sid in members:
                        value = await pipe.get(session_key(sid))
                        if value:
                            active.append((sid, json.loads(value)))
                        else:
                            expired.append(sid)
                    active.sort(key=lambda member: (member[1]["created_at"], member[0]))
                    evicted = [(sid, old, await pipe.zrange(token_index(sid), 0, -1))
                               for sid, old in active[:max(0, len(active) - MAX_SESSIONS + 1)]]
                    session["created_at"] = time()
                    pipe.multi()
                    pipe.delete(key)
                    if expired:
                        pipe.srem(user, *expired)
                    for sid, old, token_keys in evicted:
                        self._delete_session(pipe, sid, old, token_keys)
                    result = self._tokens(pipe, token_urlsafe(32), session)
                    await pipe.execute()
                for _, old, _ in evicted:
                    audit("revoke", old, ip)
                audit("token", session, ip)
                return result
            except WatchError:
                continue

    async def refresh(self, refresh, ip, grants):
        if not matches(REFRESH_TOKEN, refresh):
            return None
        key = token_key("refresh", refresh)
        used_key = token_key("used_refresh", refresh)
        while True:
            try:
                async with self.redis.pipeline(transaction=True) as pipe:
                    await pipe.watch(key, used_key)
                    sid = await pipe.get(key)
                    reused = sid is None
                    if reused:
                        sid = await pipe.get(used_key)
                    if not sid:
                        return None
                    await pipe.watch(session_key(sid))
                    value = await pipe.get(session_key(sid))
                    if not value:
                        return None
                    session = json.loads(value)
                    if reused:
                        token_keys = await pipe.zrange(token_index(sid), 0, -1)
                        pipe.multi()
                        self._delete_session(pipe, sid, session, token_keys)
                        await pipe.execute()
                        audit("revoke", session, ip)
                        return None
                    await grants.require(session)
                    session["last_ip"] = ip
                    pipe.multi()
                    pipe.delete(key)
                    pipe.zrem(token_index(sid), key)
                    pipe.set(used_key, sid, ex=REFRESH_SECONDS)
                    pipe.zadd(token_index(sid), {used_key: time() + REFRESH_SECONDS})
                    result = self._tokens(pipe, sid, session)
                    await pipe.execute()
                audit("refresh", session, ip)
                return result
            except WatchError:
                continue

    async def _logout_token(self, keys, ip):
        while True:
            try:
                async with self.redis.pipeline(transaction=True) as pipe:
                    await pipe.watch(*keys)
                    sid = None
                    for key in keys:
                        sid = await pipe.get(key)
                        if sid:
                            break
                    if not sid:
                        return False
                    await pipe.watch(session_key(sid))
                    value = await pipe.get(session_key(sid))
                    if not value:
                        return False
                    session = json.loads(value)
                    token_keys = await pipe.zrange(token_index(sid), 0, -1)
                    pipe.multi()
                    self._delete_session(pipe, sid, session, token_keys)
                    await pipe.execute()
                audit("logout", session, ip)
                return True
            except WatchError:
                continue

    async def logout(self, access, refresh, ip):
        found = False
        if matches(ACCESS_TOKEN, access):
            found = await self._logout_token([token_key("access", access)], ip)
        if matches(REFRESH_TOKEN, refresh):
            revoked = await self._logout_token([token_key("refresh", refresh), token_key("used_refresh", refresh)], ip)
            found = found or revoked
        if not found:
            audit("logout", None, ip)


async def desktop_status_payload(app_state, session, grant):
    route_kind = grant.get("route_kind") or "developer"
    plan = grant.get("plan") or route_kind
    wallet_usd = number(grant.get("balance_usd"))
    display = {}
    paygo_fallback = False

    if route_kind == "subscription":
        percent = None
        http = getattr(app_state, "http", None)
        upstream_base = getattr(app_state, "upstream", None)
        if http is not None and upstream_base:
            try:
                response = await http.get(
                    upstream_base + "/v1/sub2api/synthos-usage",
                    headers={
                        "Authorization": "Bearer " + grant["api_key"],
                        "X-SynthOS-Service": app_state.synthos_admin,
                    },
                    timeout=3,
                )
                if response.status_code == 200:
                    percent = subscription_percent_from_usage(response.json())
            except (httpx.HTTPError, ValueError):
                log.warning("Unable to read live subscription usage for desktop status; falling back to SQL")
        # SQL has no denominator. It can identify exhaustion but cannot
        # supply a percentage for a positive balance. Never expose the amount.
        if percent is None:
            remaining = number(grant.get("subscription_remaining_usd"))
            if remaining is not None and remaining <= 0:
                percent = 0
        paygo_fallback = bool(percent == 0 and grant.get("paygo_key") and wallet_usd is not None and wallet_usd > 0)
        display = percent_fields(percent)
    elif route_kind in ("paygo", "developer") and plan == route_kind:
        display = {"balance_usd": wallet_usd, "wallet_balance_usd": wallet_usd}

    return {
        "email": session["email"],
        "developer_enabled": True,
        **display,
        "rpm_limit": grant.get("rpm_limit"),
        "concurrency": grant.get("concurrency"),
        "billing_mode": "paygo" if paygo_fallback else route_kind,
        **({"paygo_fallback": True} if paygo_fallback else {}),
        "plan": plan,
    }


def _openai_error_type(status_code: int) -> str:
    if status_code == 401:
        return "authentication_error"
    if status_code == 403:
        return "permission_error"
    if status_code == 429:
        return "rate_limit_error"
    if status_code >= 500:
        return "api_error"
    return "invalid_request_error"


def _is_subscription_usage_limit(status_code: int, err_type: str, err_code: str, message: str) -> bool:
    if err_code.upper() == "USAGE_LIMIT_EXCEEDED":
        return True
    return (
        status_code == 403
        and err_type.lower() == "billing_error"
        and "usage limit exceeded" in message.lower()
    )


def normalize_desktop_error(status_code: int, raw_body: bytes, upstream_headers) -> JSONResponse | None:
    headers = {
        name: upstream_headers[name]
        for name in ERROR_PASSTHROUGH_HEADERS
        if name in upstream_headers
    }
    try:
        payload = json.loads(raw_body)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get("error"), dict):
        err = dict(payload["error"])
        msg = err.get("message") if isinstance(err.get("message"), str) else ""
        etype = err.get("type") if isinstance(err.get("type"), str) else ""
        ecode = err.get("code") if isinstance(err.get("code"), str) else ""
        if _is_subscription_usage_limit(status_code, etype, ecode, msg):
            return JSONResponse(
                {"error": {
                    "message": f"当前订阅额度已达上限（{msg}），请等待额度重置或在网页端充值按量余额。" if msg else "当前订阅额度已达上限，请等待额度重置或在网页端充值按量余额。",
                    "type": "rate_limit_error",
                    "code": "USAGE_LIMIT_EXCEEDED",
                }},
                status_code=429,
                headers=headers,
            )
        if "type" not in err:
            err["type"] = _openai_error_type(status_code)
        if "code" not in err and isinstance(err.get("type"), str):
            err["code"] = err["type"]
        return JSONResponse({"error": err}, status_code=status_code, headers=headers)
    if isinstance(payload.get("code"), str) and isinstance(payload.get("message"), str):
        err_code = payload["code"]
        msg = payload["message"]
        if _is_subscription_usage_limit(status_code, "", err_code, msg):
            return JSONResponse(
                {"error": {
                    "message": f"当前订阅额度已达上限（{msg}），请等待额度重置或在网页端充值按量余额。",
                    "type": "rate_limit_error",
                    "code": "USAGE_LIMIT_EXCEEDED",
                }},
                status_code=429,
                headers=headers,
            )
        err_type = _openai_error_type(status_code)
        return JSONResponse(
            {"error": {"message": msg, "type": err_type, "code": err_code}},
            status_code=status_code,
            headers=headers,
        )
    return None


async def resolve_desktop_token(app_state, token, *, fresh=False):
    session = await app_state.desktop_store.access_session(token)
    if session is None:
        return None, None
    return session, await app_state.desktop_grants.lookup(session, fresh=fresh)


def service_authenticated(request):
    return compare_digest(single_header(request, "x-synthos-service").encode(), request.app.state.synthos_web.encode())


def request_ip(request):
    address = single_header(request, "x-synthos-client-ip")
    try:
        return str(ip_address(address))
    except ValueError:
        return request.client.host if request.client else "unknown"


async def json_body(request):
    try:
        body = await request.json()
    except (ValueError, UnicodeError):
        return {}
    return body if isinstance(body, dict) else {}


def invalid_grant():
    return error(400, "授权凭据无效或已失效，请重新登录。", "invalid_grant")


def unavailable():
    return error(503, "桌面端登录服务暂不可用，请稍后重试。", "desktop_auth_unavailable")


def rate_limited():
    return error(429, "操作过于频繁，请稍后重试。", "desktop_rate_limited")


def model_rate_limited(message: str, *, retry_after: int | None = None):
    headers = {"Retry-After": str(retry_after)} if retry_after is not None else None
    return error(429, message, "rate_limit_error", headers=headers)


def service_denied():
    return error(403, "桌面端登录入口校验失败。", "invalid_service_identity")


@router.post("/authorize")
async def authorize(request: Request):
    if not service_authenticated(request):
        return service_denied()
    body = await json_body(request)
    try:
        webui_id = str(UUID(body.get("webui_id", "")))
    except (AttributeError, TypeError, ValueError):
        webui_id = ""
    email = body.get("email")
    if isinstance(email, str):
        email = email.strip().lower()
    if (not webui_id or not isinstance(email, str) or len(email) > 254 or email.count("@") != 1
            or any(ch.isspace() for ch in email) or not matches(STATE, body.get("state"))
            or not matches(CHALLENGE, body.get("code_challenge")) or body.get("code_challenge_method") != "S256"
            or not matches(REDIRECT, body.get("redirect_uri"))):
        return error(400, "桌面端授权请求无效。", "invalid_request")
    identity = {"webui_id": webui_id, "email": email}
    store = request.app.state.desktop_store
    try:
        if not await store.rate_allowed("authorize", webui_id, 5):
            return rate_limited()
        await request.app.state.desktop_grants.require(identity)
        code = await store.authorize(identity, body["code_challenge"], body["redirect_uri"], request_ip(request))
    except DeveloperDisabled as exc:
        return error(403, exc.message, "DEVELOPER_API_NOT_ENABLED")
    except STORE_ERRORS:
        return unavailable()
    return {"code": code}


@router.post("/token")
async def token(request: Request):
    if not service_authenticated(request):
        return service_denied()
    body = await json_body(request)
    ip = request_ip(request)
    store = request.app.state.desktop_store
    grants = request.app.state.desktop_grants
    try:
        if not await store.rate_allowed("token", ip, 30):
            return rate_limited()
        if body.get("grant_type") == "authorization_code":
            result = await store.exchange_code(body.get("code"), body.get("code_verifier"),
                                               body.get("redirect_uri"), ip, grants)
        elif body.get("grant_type") == "refresh_token":
            result = await store.refresh(body.get("refresh_token"), ip, grants)
        else:
            result = None
    except DeveloperDisabled as exc:
        return error(403, exc.message, "DEVELOPER_API_NOT_ENABLED")
    except STORE_ERRORS:
        return unavailable()
    return result if result is not None else invalid_grant()


@router.post("/history-identity")
async def history_identity(request: Request):
    """Use the verified desktop account for chat sync, including sessions created before sync shipped."""
    if not service_authenticated(request):
        return service_denied()
    scheme, _, access = single_header(request, "authorization").partition(" ")
    store = request.app.state.desktop_store
    try:
        session = await store.access_session(access) if scheme.lower() == "bearer" else None
        if not session:
            return error(401, INVALID_DESKTOP_TOKEN, "invalid_desktop_token")
        if not await store.rate_allowed("history", session["webui_id"], 120):
            return rate_limited()
        await request.app.state.desktop_grants.require(session)
    except DeveloperDisabled as exc:
        return error(403, exc.message, "DEVELOPER_API_NOT_ENABLED")
    except STORE_ERRORS:
        return unavailable()
    return JSONResponse({"webui_id": session["webui_id"], "email": session["email"]},
                        headers={"Cache-Control": "no-store"})


@router.post("/logout")
async def logout(request: Request):
    if not service_authenticated(request):
        return service_denied()
    body = await json_body(request)
    scheme, _, access = single_header(request, "authorization").partition(" ")
    try:
        await request.app.state.desktop_store.logout(access if scheme.lower() == "bearer" else None,
                                                     body.get("refresh_token"), request_ip(request))
    except STORE_ERRORS:
        return unavailable()
    return {"ok": True}
