from asyncio import Lock, create_task, get_running_loop, timeout_at
import logging
from collections import OrderedDict
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from ipaddress import ip_address
from os import environ
from pathlib import Path
import re
from secrets import compare_digest
from time import monotonic
from uuid import UUID

import asyncpg
from anyio import CancelScope
import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from starlette.background import BackgroundTask
from starlette.requests import ClientDisconnect
from redis.asyncio import Redis
from redis.exceptions import RedisError

from billing_notice import (
    BILLING_MODE_HEADER, BILLING_NOTICE_HEADER, ChatCompletionProbe, billing_mode, notify_billing_transition,
)
from onboarding import WEBUI, router as onboarding_router
from profit import router as profit_router
from cash_ledger import router as cash_ledger_router
from trial_access import trial_for_key, trial_request_body
from desktop_responses import desktop_responses_body
from desktop_auth import (
    INVALID_DESKTOP_TOKEN, STORE_ERRORS, DesktopGrantCache, DesktopStore,
    denied_message as desktop_denied_message, desktop_status_payload,
    enabled as desktop_grant_enabled, error, model_rate_limited as desktop_model_rate_limited,
    normalize_desktop_error, resolve_desktop_token, router as desktop_router,
    single_header, unavailable as desktop_unavailable,
)
from claude_access import (
    CIRCUIT_STATUS_VALUES, CLAUDE_MEMBERSHIP, EFFECTIVE_MODEL_HEADER,
    FALLBACK_HEADER, MODEL_ENDPOINTS, PLAN_REQUIRED as CLAUDE_PLAN_REQUIRED,
    REQUEST_SECONDS, TEXT_ENDPOINTS, UPSTREAM_STATUS,
    ClaudeCircuitProbe, ClaudeConfig, ClaudeContextLimit, ClaudeStore,
    ModelBody, encode, prepare_payload,
)

log = logging.getLogger(__name__)

KEY_LOOKUP = """
WITH candidates AS (
    SELECT id
    FROM public.users
    WHERE lower(email) = $1 AND status = 'active' AND deleted_at IS NULL
)
SELECT k.key, extract(epoch FROM (k.expires_at - statement_timestamp()))::float8 AS key_ttl
FROM public.api_keys AS k
WHERE k.user_id = (SELECT min(id) FROM candidates HAVING count(*) = 1)
  AND k.status = 'active' AND k.deleted_at IS NULL
  AND (k.expires_at IS NULL OR k.expires_at > statement_timestamp())
  AND ($2::uuid IS NULL OR EXISTS (
      SELECT 1 FROM public.synthos_memberships AS m
      WHERE m.webui_id = $2 AND m.email = $1 AND m.user_id = k.user_id AND m.api_key_id = k.id
  ))
ORDER BY k.created_at DESC, k.id DESC
LIMIT 1
"""
WEB_KEY_LOOKUP = "SELECT * FROM public.synthos_web_billing_keys($2::uuid, $1::text)"

PLAN_REQUIRED = "您的账号尚未开通套餐，请点击左下角「升级套餐 / 充值」联系管理员开通。"
REQUEST_HEADERS = frozenset({"accept", "content-type", "idempotency-key", "openai-beta"})
HOP_HEADERS = frozenset({
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection",
    "set-cookie", "server", "date",
})
CREDENTIAL_PARAMS = frozenset({"api_key", "apikey", "key", "token", "access_token"})
MODEL_PATH = re.compile(r"models(?:/[A-Za-z0-9_.:-]{1,160})?")
POST_PATHS = frozenset({
    "chat/completions", "completions", "responses", "responses/compact",
    "images/generations", "images/edits", "images/variations",
    "embeddings", "audio/speech", "audio/transcriptions", "audio/translations",
})
DEVELOPER_ROUTES = {("GET", "models"), ("POST", "chat/completions"), ("POST", "responses")}
DEVELOPER_BEARER = re.compile(r"(?i:bearer) (sk-[A-Za-z0-9_-]{1,252}|sdt-[A-Za-z0-9_-]{43})")
DEVELOPER_CLIENT_HEADERS = {"originator", "user-agent", "session_id", "x-codex-turn-state", "x-codex-beta-features"}


@dataclass(frozen=True)
class BillingKeys:
    subscription: str | None = None
    paygo: str | None = None
    bound: str | None = None

    @property
    def primary(self) -> str | None:
        return self.subscription or self.paygo or self.bound


@dataclass
class CachedKey:
    keys: BillingKeys
    expires: float


class KeyCache:
    def __init__(self, pool: asyncpg.Pool, entitlement_pool: asyncpg.Pool, ttl: float = 15, capacity: int = 4096):
        self.pool = pool
        self.entitlement_pool = entitlement_pool
        self.ttl = ttl
        self.capacity = capacity
        self.items: OrderedDict[tuple[str, UUID | None], CachedKey] = OrderedDict()
        self.locks = [Lock() for _ in range(32)]

    async def lookup(self, email: str, webui_id: UUID | None) -> str | None:
        return (await self.lookup_route(email, webui_id)).primary

    async def lookup_route(self, email: str, webui_id: UUID | None) -> BillingKeys:
        identity_key = (email, webui_id)
        async with self.locks[hash(identity_key) % len(self.locks)]:
            cached = self.items.get(identity_key)
            if cached is not None and monotonic() < cached.expires:
                self.items.move_to_end(identity_key)
                return cached.keys

            started = monotonic()
            async with self.pool.acquire(timeout=5) as connection:
                query = WEB_KEY_LOOKUP if webui_id is not None else KEY_LOOKUP
                record = await connection.fetchrow(query, email, webui_id)
                if webui_id is not None and record and record["native_subscription_id"] is not None:
                    await self.entitlement_pool.execute(
                        "SELECT public.synthos_ensure_native_subscription_key($1, $2)", webui_id, email
                    )
                    record = await connection.fetchrow(query, email, webui_id)
            keys = BillingKeys()
            if record:
                if webui_id is None:
                    keys = BillingKeys(bound=record["key"])
                else:
                    keys = BillingKeys(subscription=record["subscription_key"], paygo=record["paygo_key"],
                                       bound=record["bound_key"])
            lifetime = self.ttl
            if record and record["key_ttl"] is not None:
                lifetime = min(lifetime, record["key_ttl"])
            expires = started + lifetime
            if expires <= monotonic():
                # Do not forward a key that expired while the lookup was running.
                self.items.pop(identity_key, None)
                return BillingKeys()
            self.items[identity_key] = CachedKey(keys=keys, expires=expires)
            self.items.move_to_end(identity_key)
            if len(self.items) > self.capacity:
                self.items.popitem(last=False)
            return keys

    async def invalidate(self, email: str, webui_id: UUID) -> None:
        identity_key = (email, webui_id)
        async with self.locks[hash(identity_key) % len(self.locks)]:
            self.items.pop(identity_key, None)


def load_secret(name: str) -> str:
    value = (Path("/run/secrets") / name).read_text().strip()
    if not value:
        raise RuntimeError(f"Missing router secret: {name}")
    return value


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.router_token = load_secret("webui-router-token").encode()
    app.state.admin_key = load_secret("sub2api-admin-key")
    app.state.upstream = environ.get("SUB2API_BASE_URL", "http://sub2api:8080").rstrip("/")
    app.state.synthos_web = load_secret("synthos-webui-token")
    app.state.synthos_admin = load_secret("synthos-admin-token")
    app.state.claude_config = claude = ClaudeConfig.load()
    database = dict(
        host=environ.get("SUB2API_DB_HOST", "sub2api-postgres"),
        port=int(environ.get("SUB2API_DB_PORT", "5432")),
        database=environ.get("SUB2API_DB_NAME", "sub2api"),
        command_timeout=8,
        min_size=0,
        max_size=4,
    )
    async with asyncpg.create_pool(
        **database,
        user=environ.get("SUB2API_DB_USER", "webui_key_router"),
        password=load_secret("router-db-password"),
        server_settings={"default_transaction_read_only": "on", "statement_timeout": "4000"},
    ) as pool, asyncpg.create_pool(
        **database,
        user="synthos_control",
        password=load_secret("synthos-db-password"),
        server_settings={"statement_timeout": "6000"},
    ) as control:
        app.state.keys = KeyCache(pool, control)
        app.state.synthos_db = control
        async with Redis.from_url(
            claude.redis_url, decode_responses=True, socket_connect_timeout=1,
            socket_timeout=1, retry_on_timeout=False,
        ) as redis, httpx.AsyncClient(
            timeout=httpx.Timeout(300, connect=5, write=60, pool=10),
            limits=httpx.Limits(max_connections=128, max_keepalive_connections=24),
            follow_redirects=False,
            trust_env=False,
        ) as client:
            app.state.http = client
            app.state.claude_store = ClaudeStore(redis, claude)
            app.state.desktop_store = DesktopStore(redis)
            app.state.desktop_grants = DesktopGrantCache(pool, control)
            yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(onboarding_router)
app.include_router(profit_router)
app.include_router(cash_ledger_router)
app.include_router(desktop_router)


def has_router_token(request: Request) -> bool:
    scheme, _, value = single_header(request, "authorization").partition(" ")
    return scheme.lower() == "bearer" and compare_digest(value.encode(), request.app.state.router_token)


def identity(request: Request) -> tuple[str, str]:
    email = single_header(request, "x-openwebui-user-email")
    # Starlette decodes raw headers as Latin-1. aiohttp sends the email as UTF-8.
    try:
        email = email.encode("latin-1").decode("utf-8").strip().lower()
    except UnicodeDecodeError:
        email = ""
    role = single_header(request, "x-openwebui-user-role").strip().lower()
    if len(email) > 254 or email.count("@") != 1 or any(ch.isspace() for ch in email):
        email = ""
    return email, role


@app.get("/healthz")
async def health(request: Request):
    try:
        async with request.app.state.keys.pool.acquire(timeout=5) as connection:
            await connection.fetchval("SELECT 1 FROM public.synthos_memberships LIMIT 1")
            await connection.fetchval("SELECT subscription_key FROM public.synthos_web_billing_keys(NULL, NULL)")
            await connection.fetchval("SELECT 1 FROM public.synthos_trial_only LIMIT 0")
            await connection.fetchval("SELECT enabled FROM public.synthos_desktop_grant_for_web(NULL, NULL)")
            if request.app.state.claude_config.models:
                await connection.fetchval("SELECT tier FROM public.synthos_claude_membership(NULL)")
        await request.app.state.synthos_db.fetchval("SELECT 1 FROM public.synthos_requests LIMIT 1")
        await request.app.state.synthos_db.fetchval("SELECT 1 FROM public.synthos_subscription_links LIMIT 0")
        await request.app.state.synthos_db.fetchval("SELECT public.synthos_record_chat_billing(NULL, NULL, NULL, NULL)")
    except (asyncpg.PostgresError, OSError, TimeoutError):
        return error(503, "密钥数据库暂不可用。", "database_unavailable")
    return {"status": "ok"}


class ClaudeStreamingResponse(StreamingResponse):
    async def __call__(self, scope, receive, send):
        try:
            async with timeout_at(self.deadline):
                await super().__call__(scope, receive, send)
        finally:
            try:
                await close_claude(self.upstream, self.reservation)
            finally:
                if self.on_close is not None:
                    await self.on_close()


def pass_response(upstream: httpx.Response, on_completion=None, *, claude_stream=None, on_close=None) -> StreamingResponse:
    connection_headers = {name.strip().lower() for name in upstream.headers.get("connection", "").split(",")}
    headers = [
        (name, value)
        for name, value in upstream.headers.raw
        if name.decode("ascii").lower() not in HOP_HEADERS | connection_headers | {BILLING_MODE_HEADER, UPSTREAM_STATUS}
    ]
    if upstream.headers.get("content-type", "").lower().startswith("text/event-stream"):
        headers = [(name, value) for name, value in headers if name.lower() != b"x-accel-buffering"]
        headers.append((b"x-accel-buffering", b"no"))

    async def cleanup():
        try:
            await upstream.aclose()
        finally:
            if on_close is not None:
                await on_close()

    async def stream():
        content_type = upstream.headers.get("content-type", "")
        probe = ChatCompletionProbe(content_type) if on_completion else None
        circuit_probe = ClaudeCircuitProbe(claude_stream[2]) if claude_stream and content_type.startswith("text/event-stream") else None
        notification = None
        try:
            async for chunk in upstream.aiter_raw():
                if circuit_probe:
                    await circuit_probe.feed(chunk)
                if probe and probe.feed(chunk):
                    notification = create_task(on_completion())
                    probe = None
                yield chunk
            if probe and probe.finish():
                notification = create_task(on_completion())
        finally:
            if claude_stream is None:
                await cleanup()
            if notification is not None:
                await notification

    if claude_stream:
        response = ClaudeStreamingResponse(stream(), status_code=upstream.status_code)
        response.upstream = upstream
        response.reservation, response.deadline, _ = claude_stream
        response.on_close = on_close
    else:
        response = StreamingResponse(stream(), status_code=upstream.status_code, background=BackgroundTask(cleanup))
    response.raw_headers = [(name.lower(), value) for name, value in headers]
    return response


@app.api_route("/v1/{path:path}", methods=["GET", "POST"])
async def proxy(request: Request, path: str):
    if not has_router_token(request):
        return error(401, "无法验证 Open WebUI 的路由凭据。", "invalid_router_token")

    is_model_list = request.method == "GET" and MODEL_PATH.fullmatch(path)
    email, role = identity(request)
    paygo_key = None
    subject = None
    if is_model_list and role != "user":
        api_key = request.app.state.admin_key
    elif is_model_list or (request.method == "POST" and path in POST_PATHS):
        if not email or role not in {"user", "admin"}:
            return error(401, "无法验证 Open WebUI 用户身份，请重新登录。", "invalid_user_identity")
        if role == "user":
            try:
                subject = UUID(single_header(request, "x-openwebui-user-id"))
            except ValueError:
                return error(401, "无法验证 Open WebUI 用户编号，请重新登录。", "invalid_user_identity")
        try:
            keys = await request.app.state.keys.lookup_route(email, subject)
            api_key = keys.primary
            if keys.subscription:
                paygo_key = keys.paygo
        except (asyncpg.PostgresError, OSError, TimeoutError):
            return error(503, "暂时无法校验账号套餐，请稍后重试。", "database_unavailable")
        if api_key is None:
            if role != "admin":
                return error(403, PLAN_REQUIRED, "plan_required")
            api_key = request.app.state.admin_key
    else:
        return error(404, "该接口不在模型代理的转发范围内。", "unsupported_route")

    notice_identity = None
    if subject is not None and request.method == "POST" and path == "chat/completions" and (
        single_header(request, BILLING_NOTICE_HEADER) == "1"
    ):
        notice_identity = (subject, email)
    service_token = None
    if notice_identity or paygo_key or (request.method == "GET" and path == "models") or (
        request.method == "POST" and path == "chat/completions" and single_header(request, "x-synthos-reasoning") == "1"
    ):
        service_token = request.app.state.synthos_admin
    params = [(name, value) for name, value in request.query_params.multi_items() if name.lower() not in CREDENTIAL_PARAMS]
    return await forward_model(request, f"/v1/{path}", api_key, params=params, service_token=service_token,
                               paygo_key=paygo_key, notice_identity=notice_identity, check_trial=subject is not None)


@app.api_route("/internal/synthos/developer/v1/{path:path}", methods=["GET", "POST"])
async def developer_proxy(request: Request, path: str):
    if not compare_digest(single_header(request, "x-synthos-service").encode(), request.app.state.synthos_web.encode()):
        return error(403, "开发者 API 入口校验失败。", "invalid_service_identity")
    credentials = DEVELOPER_BEARER.fullmatch(single_header(request, "authorization"))
    desktop = credentials is not None and credentials[1].startswith("sdt-")
    desktop_status = desktop and (request.method, path) == ("GET", "desktop/status")
    if (request.method, path) not in DEVELOPER_ROUTES and not desktop_status:
        return error(404, "该接口不在开发者 API 范围内。", "unsupported_route")
    if not credentials:
        return error(401, "请提供有效的 Developer API Key。", "invalid_api_key")
    versions = request.query_params.getlist("client_version") if path == "models" else []
    params = {}
    if len(versions) == 1 and re.fullmatch(r"[A-Za-z0-9.+_-]{1,64}", versions[0]):
        params["client_version"] = versions[0]
    address = single_header(request, "x-synthos-client-ip")
    try:
        client_ip = str(ip_address(address)) if address else None
    except ValueError:
        return error(403, "开发者 API 入口校验失败。", "invalid_service_identity")
    api_key = credentials[1]
    if desktop:
        try:
            # Status reads must see the wallet after the last turn. Model routing retains its grant cache.
            session, grant = await resolve_desktop_token(request.app.state, api_key, fresh=desktop_status)
        except STORE_ERRORS:
            return desktop_unavailable()
        if session is None:
            return error(401, INVALID_DESKTOP_TOKEN, "invalid_desktop_token")
        if not desktop_grant_enabled(grant):
            return error(403, desktop_denied_message(grant), "DEVELOPER_API_NOT_ENABLED")
        if desktop_status:
            return await desktop_status_payload(request.app.state, session, grant)
        store = request.app.state.desktop_store
        slot = None
        try:
            slot = await store.acquire_slot(grant["user_id"], grant.get("concurrency"))
            if slot is None:
                return desktop_model_rate_limited("当前并发请求过多，请稍后重试。")
            allowed, retry_after = await store.model_rate_allowed(grant["user_id"], grant.get("rpm_limit"))
            if not allowed:
                await slot.release()
                return desktop_model_rate_limited("请求过于频繁，请稍后重试。", retry_after=retry_after)
        except STORE_ERRORS:
            if slot is not None:
                await slot.release()
            return desktop_unavailable()
        route_kind = grant.get("route_kind") or "developer"
        is_developer_lane = route_kind == "developer"
        upstream_path = f"/synthos-developer/v1/{path}" if is_developer_lane else f"/v1/{path}"
        paygo_key = grant.get("paygo_key") if route_kind == "subscription" else None
        handed_off = False
        try:
            response = await forward_model(
                request, upstream_path, grant["api_key"],
                params=params, service_token=request.app.state.synthos_admin,
                developer=is_developer_lane, desktop_client=True,
                client_ip=client_ip, paygo_key=paygo_key, check_trial=True,
                on_close=slot.release,
            )
            handed_off = isinstance(response, StreamingResponse)
            return response
        finally:
            if not handed_off:
                await slot.release()
    return await forward_model(request, f"/synthos-developer/v1/{path}", api_key,
                               params=params, service_token=request.app.state.synthos_admin, developer=True,
                               client_ip=client_ip, check_trial=True)


async def forward_model(request, path, api_key, *, params, service_token, developer=False, desktop_client=False,
                        client_ip=None, paygo_key=None, notice_identity=None, check_trial=False, on_close=None):
    endpoint = path.split("/v1/", 1)[-1]
    config = getattr(request.app.state, "claude_config", None)
    body = None
    captured = None
    options = dict(params=params, service_token=service_token, developer=developer, desktop_client=desktop_client,
                   client_ip=client_ip, paygo_key=paygo_key, notice_identity=notice_identity, on_close=on_close)
    try:
        if request.method == "POST":
            if config and endpoint in MODEL_ENDPOINTS:
                captured = ModelBody()
                if model := await captured.read(request, config):
                    if not check_trial:
                        return error(403, CLAUDE_PLAN_REQUIRED, "claude_plan_required")
                    if endpoint not in TEXT_ENDPOINTS:
                        return error(400, "Claude 专属通道支持 Chat Completions 和 Responses。", "claude_unsupported_endpoint")
                    return await forward_claude(request, path, endpoint, api_key, model, captured.json(config), options)

            if check_trial and await trial_for_key(request.app.state.keys.pool, api_key):
                body = await trial_request_body(request, path, chunks=captured.stream() if captured else None)
                options["service_token"] = request.app.state.synthos_admin
            elif captured and desktop_client and endpoint == "responses":
                body = desktop_responses_body(captured)
            elif captured:
                body = captured.stream()
            else:
                body = request.stream()
        return await relay_model(request, path, api_key, body, show_claude=check_trial, **options)
    except HTTPException as exc:
        code = "trial_access_denied" if exc.status_code == 403 else "invalid_request"
        return error(exc.status_code, exc.detail, code)
    except (asyncpg.PostgresError, OSError, TimeoutError):
        return error(503, "暂时无法校验账号权限，请稍后重试。", "database_unavailable")
    except ClientDisconnect:
        return error(400, "客户端已取消请求。", "client_disconnected")
    finally:
        if captured:
            captured.file.close()


async def send_model(request, path, api_key, body, *, params, service_token, developer=False, desktop_client=False,
                     client_ip=None, paygo_key=None, notice_identity=None, private_claude=False, on_close=None):
    url = httpx.URL(f"{request.app.state.upstream}{path}", params=params)
    accepted = REQUEST_HEADERS - {"content-type", "idempotency-key"} if private_claude else REQUEST_HEADERS
    headers = [(name, value) for name, value in request.headers.items() if name.lower() in accepted]
    if private_claude:
        headers.append(("content-type", "application/json"))
    if developer or desktop_client:
        for name in DEVELOPER_CLIENT_HEADERS:
            value = single_header(request, name)
            if value and len(value) <= 1024 and value.isascii():
                headers.append((name, value))
    headers.extend([("authorization", f"Bearer {api_key}"), ("accept-encoding", "identity")])
    if service_token:
        headers.append(("x-synthos-service", service_token))
    if paygo_key:
        headers.append(("x-synthos-paygo-key", paygo_key))
    if notice_identity:
        headers.append((BILLING_NOTICE_HEADER, "1"))
    if client_ip:
        headers.append(("x-synthos-client-ip", client_ip))
    upstream_request = httpx.Request(request.method, url, headers=headers, content=body)
    return await request.app.state.http.send(upstream_request, stream=True)


async def relay_model(request, path, api_key, body, *, show_claude=False, fallback_reason=None, **options):
    developer = options.get("developer", False)
    desktop_client = options.get("desktop_client", False)
    on_close = options.get("on_close")
    notice_identity = options.get("notice_identity")
    request_at = datetime.now(timezone.utc) if notice_identity else None
    try:
        upstream = await send_model(request, path, api_key, body, **options)
    except ClientDisconnect:
        return error(400, "客户端已取消请求。", "client_disconnected")
    except httpx.TimeoutException:
        return error(504, "Sub2API 响应超时，请稍后重试。", "upstream_timeout")
    except httpx.RequestError:
        return error(502, "暂时无法连接 Sub2API，请稍后重试。", "upstream_unavailable")
    if (developer or desktop_client) and upstream.is_success:
        media_type = upstream.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if media_type not in {"application/json", "text/event-stream"} and not media_type.endswith("+json"):
            await upstream.aclose()
            return error(502, "开发者 API 上游返回了无效的响应格式。", "invalid_upstream_response")
    if desktop_client and not developer and upstream.status_code >= 400:
        try:
            raw_error = await upstream.aread()
        except httpx.HTTPError:
            await upstream.aclose()
            return error(502, "暂时无法读取上游错误信息。", "invalid_upstream_response")
        await upstream.aclose()
        normalized = normalize_desktop_error(upstream.status_code, raw_error, upstream.headers)
        if normalized is not None:
            return normalized
        return Response(raw_error, status_code=upstream.status_code,
                        media_type=upstream.headers.get("content-type", "application/json"))
    if upstream.is_success and request.method == "GET" and path.endswith("/v1/models"):
        config = getattr(request.app.state, "claude_config", None)
        if config and (not (developer or desktop_client) or not options["params"]):
            return await claude_catalogue(request, upstream, api_key, show_claude)
    if fallback_reason:
        upstream.headers[FALLBACK_HEADER] = fallback_reason
        upstream.headers[EFFECTIVE_MODEL_HEADER] = request.app.state.claude_config.fallback
    on_completion = None
    if notice_identity and (mode := billing_mode(upstream)):
        on_completion = partial(notify_billing_transition, request.app.state, WEBUI, *notice_identity, mode, request_at)
    return pass_response(upstream, on_completion, on_close=on_close)


async def claude_catalogue(request, upstream, api_key, show_claude):
    state = request.app.state
    config = state.claude_config
    try:
        await upstream.aread()
        data = upstream.json()
    except (httpx.HTTPError, ValueError):
        return error(502, "暂时无法读取模型列表。", "invalid_upstream_response")
    finally:
        await upstream.aclose()
    headers = {
        name: upstream.headers[name]
        for name in ("x-request-id", "x-client-request-id")
        if name in upstream.headers
    }
    if not isinstance(data, dict) or not isinstance(data.get("data"), list):
        return JSONResponse(data, status_code=upstream.status_code, headers=headers)
    data["data"] = [item for item in data["data"] if not isinstance(item, dict) or not config.matches(item.get("id"))]
    if show_claude and config.models:
        try:
            member = await state.keys.pool.fetchrow(CLAUDE_MEMBERSHIP, api_key)
        except (asyncpg.PostgresError, OSError, TimeoutError):
            # Leave the ordinary model list usable through a Claude entitlement outage.
            log.warning("Unable to load Claude catalogue entitlement")
        else:
            if member:
                data["data"].extend(config.catalogue(member["tier"]))
    headers["Cache-Control"] = "private, no-store"
    return JSONResponse(data, status_code=upstream.status_code, headers=headers)


async def close_claude(upstream, reservation, *, refund=False):
    with CancelScope(shield=True):
        try:
            if upstream is not None:
                await upstream.aclose()
        finally:
            try:
                await reservation.release(refund=refund)
            except RedisError:
                log.warning("Unable to finalize Claude reservation; lease will expire")


async def forward_claude(request, path, endpoint, api_key, model, payload, options):
    state = request.app.state
    config = state.claude_config
    if options["developer"]:
        # Use Sub2API's existing scoped-key, IP and account checks before deciding entitlement.
        headers = {"authorization": "Bearer " + api_key, "x-synthos-service": state.synthos_admin}
        if options["client_ip"]:
            headers["x-synthos-client-ip"] = options["client_ip"]
        try:
            auth = await state.http.get(state.upstream + "/synthos-developer/v1/claude-auth", headers=headers, timeout=3)
        except httpx.RequestError:
            return error(503, "暂时无法校验开发者密钥。", "claude_auth_unavailable")
        if not auth.is_success:
            return error(auth.status_code, "无法使用当前开发者密钥访问 Claude。", "claude_developer_auth")

    member = await state.keys.pool.fetchrow(CLAUDE_MEMBERSHIP, api_key)
    # An older database or a stale entitlement must never reach a paid fallback.
    if not member or member["tier"] != "annual":
        return error(403, CLAUDE_PLAN_REQUIRED, "claude_plan_required")
    if model not in config.models:
        return error(404, "此 Claude 模型未开放。", "claude_model_not_found")
    store = state.claude_store
    try:
        body = encode(prepare_payload(payload, endpoint, model, config))
    except ClaudeContextLimit:
        return await claude_fallback(request, path, api_key, payload, options, "context_limit")
    # Background title, follow-up and tag jobs use the flagship directly.
    if not options["developer"] and not options.get("desktop_client") and single_header(request, "x-synthos-claude-background") == "1":
        return await claude_fallback(request, path, api_key, payload, options, None)
    try:
        reservation, reason = await store.admit(request, member["user_id"])
    except RedisError:
        reservation, reason = None, "upstream_unavailable"
        log.warning("Claude admission store is unavailable")
    if reason:
        return await claude_fallback(request, path, api_key, payload, options, reason)

    upstream = None
    stream_attached = attempted = refund = False
    fallback_reason = "upstream_unavailable"
    deadline = get_running_loop().time() + REQUEST_SECONDS
    try:
        # A queued request may outlive its entitlement. A revocation or plan
        # change must never consume the originally reserved tier.
        latest = await state.keys.pool.fetchrow(CLAUDE_MEMBERSHIP, api_key)
        if latest != member:
            return error(403, CLAUDE_PLAN_REQUIRED, "claude_plan_required")
        async with timeout_at(deadline):
            attempted = True
            upstream = await send_model(request, "/synthos-claude/v1/" + endpoint, config.api_key, body,
                                        params={}, service_token=state.synthos_admin, private_claude=True)
            status = upstream.headers.get(UPSTREAM_STATUS, "")
            if status in CIRCUIT_STATUS_VALUES:
                refund = True
                fallback_reason = "circuit_open"
                await store.trip(int(status))
            elif upstream.is_success:
                media_type = upstream.headers.get("content-type", "").split(";", 1)[0]
                if media_type in {"application/json", "text/event-stream"}:
                    response = pass_response(upstream, claude_stream=(reservation, deadline, store), on_close=options.get("on_close"))
                    stream_attached = True
                    return response
            elif upstream.status_code in {400, 413, 415, 422}:
                refund = True
                data = await upstream.aread()
                return Response(data, status_code=upstream.status_code, media_type="application/json")
            else:
                refund = upstream.status_code < 500
    except (httpx.RequestError, TimeoutError, RedisError):
        log.warning("Claude upstream request could not complete before response headers")
    finally:
        if not stream_attached:
            await close_claude(upstream, reservation, refund=refund or not attempted)
    return await claude_fallback(request, path, api_key, payload, options, fallback_reason)


async def claude_fallback(request, path, api_key, payload, options, reason):
    config = request.app.state.claude_config
    adapted = {key: value for key, value in payload.items()
               if key not in {"thinking", "output_config", "reasoning", "reasoning_effort"}}
    adapted["model"] = config.fallback
    return await relay_model(request, path, api_key, encode(adapted), fallback_reason=reason, **options)
