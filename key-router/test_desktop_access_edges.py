"""Edge-case coverage for SynthOS Desktop subscription/PayGo access."""

import asyncio
from base64 import urlsafe_b64encode
from collections import defaultdict
from functools import wraps
from hashlib import sha256
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import FastAPI
import httpx
import pytest
from redis.exceptions import RedisError, WatchError

import app as gateway
import desktop_auth
from desktop_auth import DesktopGrantCache, DesktopStore, KEY_PREFIX


class MemoryRedis:
    """Async Redis double with expirations, WATCH conflicts, and failure switches."""

    def __init__(self):
        self.data = {}
        self.expires = {}
        self.versions = defaultdict(int)
        self.now = 0
        self.fail_pipeline = False
        self.fail_get = False
        self.fail_pipeline_after = None
        self.pipeline_calls = 0

    def read(self, key):
        if self.expires.get(key, float("inf")) <= self.now:
            self.command("delete", key)
        return self.data.get(key)

    def version(self, key):
        self.read(key)
        return self.versions[key]

    def command(self, name, key, *args, **kwargs):
        if name == "delete":
            for target in (key, *args):
                self.data.pop(target, None)
                self.expires.pop(target, None)
                self.versions[target] += 1
            return 1
        value = self.read(key)
        if name == "get":
            return value
        if name == "smembers":
            return set(value or ())
        if name == "zrange":
            items = sorted((value or {}).items(), key=lambda pair: (pair[1], pair[0]))
            return items if kwargs.get("withscores") else [member for member, _ in items]
        if name == "ttl":
            if key not in self.expires:
                return -1
            return max(0, int(self.expires[key] - self.now))
        if name == "set":
            self.data[key] = args[0]
            self.expires[key] = self.now + kwargs["ex"]
        elif name == "incr":
            self.data[key] = int(value or 0) + 1
        elif name == "expire":
            if value is None or (kwargs.get("nx") and key in self.expires):
                return False
            self.expires[key] = self.now + args[0]
            self.versions[key] += 1
            return self.data.get(key)
        elif name == "sadd":
            self.data[key] = set(value or ()) | set(args)
        elif name == "srem":
            self.data[key] = set(value or ()) - set(args)
        elif name == "zadd":
            self.data[key] = dict(value or {}, **args[0])
        elif name == "zrem":
            self.data[key] = {member: score for member, score in (value or {}).items() if member not in args}
        elif name == "zremrangebyscore":
            if value is not None:
                self.data[key] = {member: score for member, score in value.items() if score > args[1]}
        else:
            raise AssertionError(name)
        self.versions[key] += 1
        return self.data.get(key)

    async def get(self, key):
        if self.fail_get:
            raise RedisError("redis get unavailable")
        return self.read(key)

    async def set(self, key, value, **kwargs):
        return self.command("set", key, value, **kwargs)

    async def zrem(self, key, *members):
        return self.command("zrem", key, *members)

    def pipeline(self, transaction=True):
        self.pipeline_calls += 1
        if self.fail_pipeline or (
            self.fail_pipeline_after is not None and self.pipeline_calls >= self.fail_pipeline_after
        ):
            raise RedisError("redis pipeline unavailable")
        return MemoryPipeline(self)


class MemoryPipeline:
    def __init__(self, redis):
        self.redis = redis
        self.watched = {}
        self.queued = []
        self.in_transaction = True

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def watch(self, *keys):
        self.in_transaction = False
        for key in keys:
            self.watched.setdefault(key, self.redis.version(key))
        return True

    def multi(self):
        self.in_transaction = True
        return self

    def __getattr__(self, name):
        def call(*args, **kwargs):
            if self.in_transaction:
                self.queued.append((name, args, kwargs))
                return self

            async def read():
                await asyncio.sleep(0)
                return self.redis.command(name, *args, **kwargs)

            return read()
        return call

    async def execute(self):
        if any(self.redis.version(key) != version for key, version in self.watched.items()):
            raise WatchError
        return [self.redis.command(name, *args, **kwargs) for name, args, kwargs in self.queued]


VERIFIER = "A" * 43
CHALLENGE = urlsafe_b64encode(sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()
REDIRECT = "http://127.0.0.1:49152/callback"
INTERNAL = "/internal/synthos/desktop/"
DEVELOPER = "/internal/synthos/developer/v1/"
SERVICE = {"X-SynthOS-Service": "fixture-service", "X-SynthOS-Client-IP": "192.0.2.4"}
GRANT = {
    "user_id": 123, "api_key": "sk-fixture", "paygo_key": None, "enabled": True,
    "route_kind": "developer", "plan": "developer", "rpm_limit": 20,
    "concurrency": 2, "balance_usd": 10.5, "subscription_remaining_usd": None,
    "user_status": "active", "native_subscription_id": None, "deny_reason": None,
}
EMAIL = "desktop@example.com"


def make_grant(**overrides):
    grant = dict(GRANT)
    grant.update(overrides)
    return grant


@pytest.fixture
def service():
    redis = MemoryRedis()
    pool = SimpleNamespace(fetchrow=AsyncMock(return_value=make_grant()))
    entitlement_pool = SimpleNamespace(execute=AsyncMock(return_value=None))
    app = FastAPI()
    app.state.desktop_store = DesktopStore(redis)
    app.state.desktop_grants = DesktopGrantCache(pool, entitlement_pool)
    app.state.synthos_web = SERVICE["X-SynthOS-Service"]
    app.state.synthos_admin = "fixture-admin"
    app.state.router_token = b"fixture-router"
    app.state.upstream = "http://sub2api.test"
    app.state.http = None
    app.include_router(desktop_auth.router)
    app.add_api_route(DEVELOPER + "{path:path}", gateway.developer_proxy, methods=["GET", "POST"])
    app.add_api_route("/v1/{path:path}", gateway.proxy, methods=["GET", "POST"])
    return SimpleNamespace(
        app=app, redis=redis, pool=pool, entitlement_pool=entitlement_pool, user=str(uuid4())
    )


def async_test(function):
    # Run async tests without requiring pytest-asyncio.
    @wraps(function)
    def runner(*args, **kwargs):
        return asyncio.run(function(*args, **kwargs))
    return runner


def client(service):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=service.app), base_url="http://router", headers=SERVICE
    )


async def authorize(http, service, **overrides):
    body = dict(
        webui_id=service.user, email=EMAIL, state="a" * 32,
        code_challenge=CHALLENGE, code_challenge_method="S256", redirect_uri=REDIRECT,
    )
    body.update(overrides)
    return await http.post(INTERNAL + "authorize", json=body)


async def exchange(http, code, **overrides):
    payload = dict(
        grant_type="authorization_code", code=code, code_verifier=VERIFIER, redirect_uri=REDIRECT
    )
    payload.update(overrides)
    return await http.post(INTERNAL + "token", json=payload)


async def login(http, service, **overrides):
    response = await authorize(http, service, **overrides)
    assert response.status_code == 200
    response = await exchange(http, response.json()["code"])
    assert response.status_code == 200
    return response.json()


async def refresh(http, refresh_token):
    return await http.post(
        INTERNAL + "token",
        json={"grant_type": "refresh_token", "refresh_token": refresh_token},
    )


def auth(token):
    return {"Authorization": "Bearer " + token}


def assert_error(response, code, status):
    assert response.status_code == status
    error = response.json()["error"]
    assert error["code"] == code
    assert error["type"] == code
    assert error["message"]


def assert_error_message(response, code, status, message):
    assert_error(response, code, status)
    assert response.json()["error"]["message"] == message


async def settle():
    for _ in range(4):
        await asyncio.sleep(0)


# ---------------------------------------------------------------------------
# 1. Routing priority and forwarding paths
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "route_kind,paygo_key,expected_path,expected_developer,expected_paygo",
    [
        ("subscription", "pg-sub", "/v1/models", False, "pg-sub"),
        ("subscription", None, "/v1/models", False, None),
        ("paygo", "pg-must-not-forward", "/v1/models", False, None),
        ("developer", "pg-must-not-forward", "/synthos-developer/v1/models", True, None),
    ],
)
@async_test
async def test_desktop_route_forwarding_paths_and_flags(
    service, monkeypatch, route_kind, paygo_key, expected_path, expected_developer, expected_paygo
):
    service.pool.fetchrow.return_value = make_grant(
        route_kind=route_kind, plan=route_kind, paygo_key=paygo_key
    )
    stub = AsyncMock(return_value={"forwarded": True})
    monkeypatch.setattr(gateway, "forward_model", stub)
    async with client(service) as http:
        tokens = await login(http, service)
        response = await http.get(
            DEVELOPER + "models?client_version=1.2.3", headers=auth(tokens["access_token"])
        )
        assert response.status_code == 200 and response.json() == {"forwarded": True}
    args, kwargs = stub.await_args
    assert args[1:] == (expected_path, "sk-fixture")
    assert kwargs["params"] == {"client_version": "1.2.3"}
    assert kwargs["service_token"] == "fixture-admin"
    assert kwargs["developer"] is expected_developer
    assert kwargs["desktop_client"] is True
    assert kwargs["client_ip"] == "192.0.2.4"
    assert kwargs["paygo_key"] == expected_paygo
    assert kwargs["check_trial"] is True
    assert callable(kwargs["on_close"])
    assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0


@pytest.mark.parametrize(
    "route_kind,paygo_key,expected_path,expected_paygo_header",
    [
        ("subscription", "pg-sub", "/v1/models", "pg-sub"),
        ("subscription", None, "/v1/models", None),
        ("paygo", "pg-must-not-forward", "/v1/models", None),
        ("developer", "pg-must-not-forward", "/synthos-developer/v1/models", None),
    ],
)
@async_test
async def test_desktop_forwarded_http_headers(
    service, route_kind, paygo_key, expected_path, expected_paygo_header
):
    service.pool.fetchrow.return_value = make_grant(
        route_kind=route_kind, plan=route_kind, paygo_key=paygo_key
    )
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(
            200, stream=httpx.ByteStream(b'{"data":[]}'),
            headers={"content-type": "application/json"}, request=request
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as upstream_http:
        service.app.state.http = upstream_http
        async with client(service) as http:
            tokens = await login(http, service)
            response = await http.get(
                DEVELOPER + "models?client_version=1.2.3",
                headers={**auth(tokens["access_token"]), "Originator": "codex_cli_rs"},
            )
            assert response.status_code == 200
            assert response.json() == {"data": []}
    request = seen[0]
    assert request.url.path == expected_path
    assert request.url.params.get("client_version") == "1.2.3"
    assert request.headers["authorization"] == "Bearer sk-fixture"
    assert request.headers["x-synthos-service"] == "fixture-admin"
    assert request.headers["originator"] == "codex_cli_rs"
    if expected_paygo_header is None:
        assert "x-synthos-paygo-key" not in request.headers
    else:
        assert request.headers["x-synthos-paygo-key"] == expected_paygo_header


# ---------------------------------------------------------------------------
# 2. Trial interception and status transitions
# ---------------------------------------------------------------------------

@async_test
async def test_trial_only_blocks_authorize_token_refresh_and_status(service, monkeypatch):
    clock = [0]
    monkeypatch.setattr(desktop_auth, "monotonic", lambda: clock[0])
    trial = make_grant(
        enabled=False, api_key=None, deny_reason="trial_only",
        route_kind="subscription", plan="plus",
    )
    async with client(service) as http:
        service.pool.fetchrow.return_value = trial
        assert_error_message(
            await authorize(http, service), "DEVELOPER_API_NOT_ENABLED", 403,
            desktop_auth.TRIAL_DISABLED,
        )
        service.pool.fetchrow.return_value = make_grant()
        code = (await authorize(http, service)).json()["code"]
        service.pool.fetchrow.return_value = trial
        assert_error_message(
            await exchange(http, code), "DEVELOPER_API_NOT_ENABLED", 403,
            desktop_auth.TRIAL_DISABLED,
        )
        service.pool.fetchrow.return_value = make_grant()
        tokens = await login(http, service)
        service.pool.fetchrow.return_value = trial
        clock[0] = 15
        assert_error_message(
            await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
            "DEVELOPER_API_NOT_ENABLED", 403, desktop_auth.TRIAL_DISABLED,
        )
        assert_error_message(
            await refresh(http, tokens["refresh_token"]),
            "DEVELOPER_API_NOT_ENABLED", 403, desktop_auth.TRIAL_DISABLED,
        )


@async_test
async def test_trial_to_paid_reauthorize_recovers_immediately(service):
    async with client(service) as http:
        service.pool.fetchrow.return_value = make_grant(
            enabled=False, api_key=None, deny_reason="trial_only", route_kind="subscription"
        )
        assert_error_message(
            await authorize(http, service), "DEVELOPER_API_NOT_ENABLED", 403,
            desktop_auth.TRIAL_DISABLED,
        )
        service.pool.fetchrow.return_value = make_grant(
            enabled=True, api_key="sk-paid", deny_reason=None, route_kind="subscription",
            plan="plus", subscription_remaining_usd=4.0,
        )
        response = await authorize(http, service)
        assert response.status_code == 200
        response = await exchange(http, response.json()["code"])
        assert response.status_code == 200
        tokens = response.json()
        status = await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"]))
        assert status.status_code == 200
        payload = status.json()
        assert payload["billing_mode"] == "subscription"
        assert payload["plan"] == "plus"
        assert "balance_usd" not in payload and "wallet_balance_usd" not in payload
        assert payload.get("remaining_percent") is None


@async_test
async def test_status_recovers_immediately_after_trial(service, monkeypatch):
    clock = [0]
    monkeypatch.setattr(desktop_auth, "monotonic", lambda: clock[0])
    paid = make_grant(route_kind="subscription", plan="plus", subscription_remaining_usd=6.5)
    trial = make_grant(
        enabled=False, api_key=None, deny_reason="trial_only",
        route_kind="subscription", plan="plus",
    )
    async with client(service) as http:
        service.pool.fetchrow.return_value = paid
        tokens = await login(http, service)
        service.pool.fetchrow.return_value = trial
        clock[0] = 15
        assert_error_message(
            await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
            "DEVELOPER_API_NOT_ENABLED", 403, desktop_auth.TRIAL_DISABLED,
        )
        service.pool.fetchrow.return_value = paid
        clock[0] = 16
        response = await http.get(
            DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])
        )
        assert response.status_code == 200
        assert response.json()["plan"] == "plus"
        assert not any("usd" in key for key in response.json())


@async_test
async def test_subscription_expiry_refresh_fails_immediately(service):
    async with client(service) as http:
        service.pool.fetchrow.return_value = make_grant(
            route_kind="subscription", plan="plus", subscription_remaining_usd=8.0
        )
        tokens = await login(http, service)
        service.pool.fetchrow.return_value = make_grant(
            enabled=False, api_key=None, deny_reason="subscription_expired",
            route_kind="subscription", plan="plus", subscription_remaining_usd=0.0,
        )
        assert_error_message(
            await refresh(http, tokens["refresh_token"]),
            "DEVELOPER_API_NOT_ENABLED", 403, desktop_auth.DEVELOPER_DISABLED,
        )


@async_test
async def test_subscription_expiry_status_denied_before_cache_expiry(service, monkeypatch):
    clock = [0]
    monkeypatch.setattr(desktop_auth, "monotonic", lambda: clock[0])
    async with client(service) as http:
        service.pool.fetchrow.return_value = make_grant(
            route_kind="subscription", plan="plus", subscription_remaining_usd=8.0
        )
        tokens = await login(http, service)
        service.pool.fetchrow.return_value = make_grant(
            enabled=False, api_key=None, deny_reason="subscription_expired",
            route_kind="subscription", plan="plus", subscription_remaining_usd=0.0,
        )
        clock[0] = 1
        assert_error_message(
            await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
            "DEVELOPER_API_NOT_ENABLED", 403, desktop_auth.DEVELOPER_DISABLED,
        )


# ---------------------------------------------------------------------------
# 3. Native subscription lazy key creation
# ---------------------------------------------------------------------------

@async_test
async def test_native_subscription_lazy_creates_key_then_rechecks_pool(service):
    first = make_grant(
        native_subscription_id=987, enabled=False, api_key=None, route_kind="subscription"
    )
    second = make_grant(
        native_subscription_id=987, enabled=True, api_key="sk-native",
        route_kind="subscription", plan="plus",
    )
    service.pool.fetchrow.side_effect = [first, second]
    async with client(service) as http:
        response = await authorize(http, service)
        assert response.status_code == 200
    expected_identity = (desktop_auth.UUID(service.user), EMAIL)
    assert service.entitlement_pool.execute.await_count == 1
    assert service.entitlement_pool.execute.await_args.args == (
        "SELECT public.synthos_ensure_native_subscription_key($1, $2)",
        *expected_identity,
    )
    assert service.pool.fetchrow.await_count == 2
    for call in service.pool.fetchrow.await_args_list:
        assert call.args == (desktop_auth.DESKTOP_KEY_LOOKUP, *expected_identity)


@async_test
async def test_no_native_subscription_skips_entitlement_ensure(service):
    service.pool.fetchrow.return_value = make_grant(native_subscription_id=None)
    async with client(service) as http:
        assert (await authorize(http, service)).status_code == 200
    assert service.entitlement_pool.execute.await_count == 0
    assert service.pool.fetchrow.await_count == 1


@pytest.mark.parametrize(
    "second_grant,expected_message",
    [
        (
            make_grant(
                native_subscription_id=444, enabled=False, api_key=None,
                deny_reason="trial_only",
            ),
            desktop_auth.TRIAL_DISABLED,
        ),
        (
            make_grant(
                native_subscription_id=444, enabled=True, api_key=None, deny_reason=None,
            ),
            desktop_auth.DEVELOPER_DISABLED,
        ),
        (None, desktop_auth.DEVELOPER_DISABLED),
    ],
)
@async_test
async def test_native_subscription_denied_when_recheck_still_unauthorized(
    service, second_grant, expected_message
):
    first = make_grant(
        native_subscription_id=444, enabled=False, api_key=None, route_kind="subscription"
    )
    service.pool.fetchrow.side_effect = [first, second_grant]
    async with client(service) as http:
        response = await authorize(http, service)
    assert_error_message(response, "DEVELOPER_API_NOT_ENABLED", 403, expected_message)
    assert service.entitlement_pool.execute.await_count == 1
    assert service.pool.fetchrow.await_count == 2


# ---------------------------------------------------------------------------
# 4. Unified desktop rate limiting
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("grant_concurrency,effective_limit", [(1, 1), (2, 2), (5, 2)])
@async_test
async def test_concurrency_limit_per_user_id_and_normal_release(
    service, monkeypatch, grant_concurrency, effective_limit
):
    service.pool.fetchrow.return_value = make_grant(
        plan="ultra" if effective_limit == 1 else "pro",
        concurrency=grant_concurrency, rpm_limit=20,
    )
    started = 0
    full = asyncio.Event()
    release = asyncio.Event()

    async def forward(request, path, api_key, **kwargs):
        nonlocal started
        started += 1
        if started >= effective_limit:
            full.set()
        await release.wait()
        return {"ok": True}

    monkeypatch.setattr(gateway, "forward_model", forward)
    async with client(service) as http:
        first = await login(http, service)
        second = await login(http, service, webui_id=str(uuid4()), email="second@example.com")
        second_headers = auth(second["access_token"])
        first_headers = auth(first["access_token"])
        held_headers = [first_headers, second_headers][:effective_limit]
        tasks = [
            asyncio.create_task(http.get(DEVELOPER + "models", headers=headers))
            for headers in held_headers
        ]
        await asyncio.wait_for(full.wait(), timeout=2)
        denied = await http.get(DEVELOPER + "models", headers=second_headers)
        assert_error(denied, "rate_limit_error", 429)
        assert denied.json()["error"]["message"]
        active = service.redis.read(KEY_PREFIX + "conc:123")
        assert active is not None and len(active) == effective_limit
        release.set()
        results = await asyncio.gather(*tasks)
        assert [response.status_code for response in results] == [200] * effective_limit
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        again = await http.get(DEVELOPER + "models", headers=first_headers)
        assert again.status_code == 200


class FakeUpstream:
    def __init__(self, chunks=(), *, status=200, content_type="text/event-stream",
                 error=None, hold=False):
        self.status_code = status
        self.is_success = 200 <= status < 400
        self.headers = httpx.Headers({"content-type": content_type})
        self._chunks = list(chunks)
        self._error = error
        self._hold = hold
        self.started = asyncio.Event()
        self.gate = asyncio.Event()
        if not hold:
            self.gate.set()
        self.closed = False

    async def aiter_raw(self):
        self.started.set()
        for index, chunk in enumerate(self._chunks):
            if index > 0 and self._hold:
                await self.gate.wait()
            yield chunk
        if self._hold:
            await self.gate.wait()
        if self._error is not None:
            raise self._error

    async def aclose(self):
        self.closed = True


@async_test
async def test_streaming_sse_completion_releases_concurrency_slot(service, monkeypatch):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="ultra", concurrency=1, rpm_limit=20,
        subscription_remaining_usd=5.0,
    )
    held = FakeUpstream([b'data: {"x":1}\n\n', b"data: [DONE]\n\n"], hold=True)
    calls = []
    final = FakeUpstream([b'{"ok":true}'], content_type="application/json")

    async def fake_send(request, path, api_key, body, **kwargs):
        calls.append((path, kwargs))
        return held if len(calls) == 1 else final

    monkeypatch.setattr(gateway, "send_model", fake_send)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])
        first_task = asyncio.create_task(http.get(DEVELOPER + "models", headers=headers))
        await asyncio.wait_for(held.started.wait(), timeout=2)
        denied = await http.get(DEVELOPER + "models", headers=headers)
        assert_error(denied, "rate_limit_error", 429)
        assert calls[0][0] == "/v1/models"
        assert calls[0][1]["desktop_client"] is True and calls[0][1]["developer"] is False
        held.gate.set()
        first = await first_task
        assert first.status_code == 200
        assert b"data: [DONE]" in first.content
        assert held.closed
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        second = await http.get(DEVELOPER + "models", headers=headers)
        assert second.status_code == 200
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0


@async_test
async def test_streaming_exception_releases_concurrency_slot(service, monkeypatch):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="ultra", concurrency=1, rpm_limit=20,
        subscription_remaining_usd=5.0,
    )
    failed = FakeUpstream(
        [b"data: partial\n\n"], error=httpx.ReadError("upstream disconnected"), hold=True
    )
    calls = []
    final = FakeUpstream([b'{"ok":true}'], content_type="application/json")

    async def fake_send(request, path, api_key, body, **kwargs):
        calls.append(path)
        return failed if len(calls) == 1 else final

    monkeypatch.setattr(gateway, "send_model", fake_send)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])
        first_task = asyncio.create_task(http.get(DEVELOPER + "models", headers=headers))
        await asyncio.wait_for(failed.started.wait(), timeout=2)
        denied = await http.get(DEVELOPER + "models", headers=headers)
        assert_error(denied, "rate_limit_error", 429)
        failed.gate.set()
        await asyncio.gather(first_task, return_exceptions=True)
        await settle()
        assert failed.closed
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        again = await http.get(DEVELOPER + "models", headers=headers)
        assert again.status_code == 200


async def asgi_get_cancel_mid_stream(app, path, headers):
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.4"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": [(name.lower().encode(), value.encode()) for name, value in headers.items()],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    messages = []
    request_sent = False
    first_chunk = asyncio.Event()
    never = asyncio.Event()

    async def receive():
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await never.wait()
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)
        if message["type"] == "http.response.body" and message.get("body"):
            first_chunk.set()

    task = asyncio.create_task(app(scope, receive, send))
    await asyncio.wait_for(first_chunk.wait(), timeout=2)
    # ASGI servers cancel the response task when the client goes away.
    task.cancel()
    try:
        await task
    except (asyncio.CancelledError, Exception):
        pass
    return messages


@async_test
async def test_streaming_client_disconnect_releases_concurrency_slot(service, monkeypatch):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="ultra", concurrency=1, rpm_limit=20,
        subscription_remaining_usd=5.0,
    )
    first_upstream = FakeUpstream([b"data: one\n\n", b"data: two\n\n"], hold=True)
    calls = []
    final = FakeUpstream([b'{"ok":true}'], content_type="application/json")

    async def fake_send(request, path, api_key, body, **kwargs):
        calls.append(path)
        return first_upstream if len(calls) == 1 else final

    monkeypatch.setattr(gateway, "send_model", fake_send)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = {**SERVICE, **auth(tokens["access_token"])}
        messages = await asgi_get_cancel_mid_stream(
            service.app, DEVELOPER + "models", headers
        )
        assert any(
            message["type"] == "http.response.body" and message.get("body")
            for message in messages
        )
        await settle()
        assert first_upstream.closed
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        again = await http.get(DEVELOPER + "models", headers=auth(tokens["access_token"]))
        assert again.status_code == 200


@pytest.mark.parametrize(
    "grant_rpm,effective_limit",
    [(20, 20), (4, 4), (999, 20)],
)
@async_test
async def test_rpm_limit_retry_after_and_no_slot_leak(
    service, monkeypatch, grant_rpm, effective_limit
):
    service.pool.fetchrow.return_value = make_grant(
        plan="ultra" if grant_rpm == 4 else "pro",
        concurrency=2, rpm_limit=grant_rpm,
    )

    async def forward(request, path, api_key, **kwargs):
        return {"ok": True}

    monkeypatch.setattr(gateway, "forward_model", forward)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])
        for _ in range(effective_limit):
            response = await http.get(DEVELOPER + "models", headers=headers)
            assert response.status_code == 200
            assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        denied = await http.get(DEVELOPER + "models", headers=headers)
        assert_error(denied, "rate_limit_error", 429)
        assert denied.json()["error"]["message"]
        retry_after = denied.headers.get("retry-after")
        assert retry_after is not None
        assert retry_after.isdigit() and 1 <= int(retry_after) <= 60
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
        service.redis.now += 60
        again = await http.get(DEVELOPER + "models", headers=headers)
        assert again.status_code == 200
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0


@pytest.mark.parametrize("mode", ["pipeline", "get", "rpm_pipeline"])
@async_test
async def test_redis_failure_fails_closed_503(service, monkeypatch, mode):
    service.pool.fetchrow.return_value = make_grant()
    forward = AsyncMock(return_value={"ok": True})
    monkeypatch.setattr(gateway, "forward_model", forward)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])
        if mode == "pipeline":
            service.redis.fail_pipeline = True
        elif mode == "get":
            service.redis.fail_get = True
        else:
            service.redis.fail_pipeline_after = service.redis.pipeline_calls + 2
        response = await http.get(DEVELOPER + "models", headers=headers)
        assert_error(response, "desktop_auth_unavailable", 503)
        assert forward.await_count == 0
        if mode == "rpm_pipeline":
            assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
            service.redis.fail_pipeline_after = None
            again = await http.get(DEVELOPER + "models", headers=headers)
            assert again.status_code == 200


# ---------------------------------------------------------------------------
# 5. /v1/desktop/status balance display (0.2.0 compatible)
# ---------------------------------------------------------------------------

class FakeHttp:
    def __init__(self, response=None, exc=None):
        if exc is not None:
            self.get = AsyncMock(side_effect=exc)
        else:
            self.get = AsyncMock(return_value=response)


def usage_response(payload, status=200):
    return httpx.Response(status, json=payload)


@pytest.mark.parametrize(
    "plan,usage,expected_percent",
    [
        (
            "plus",
            {
                "status": "active",
                "windows": [
                    {"period": "5h", "limit_usd": 1.0, "used_usd": 0.0},
                    {"period": "day", "limit_usd": None, "used_usd": 0.0},
                    {"period": "week", "limit_usd": 20.0, "used_usd": 5.0},
                    {"period": "month", "limit_usd": 100.0, "used_usd": 10.0},
                ],
            },
            75,
        ),
        (
            "ultra",
            {
                "status": "active",
                "windows": [
                    {"period": "day", "limit_usd": 0, "used_usd": 0},
                    {"period": "5h", "limit_usd": 0.5, "used_usd": 0.0},
                    {"period": "week", "limit_usd": 50.0, "used_usd": 45.0},
                    {"period": "month", "limit_usd": 200.0, "used_usd": 10.0},
                ],
            },
            10,
        ),
    ],
)
@async_test
async def test_status_prefers_usage_windows_and_ignores_5h_and_unlimited(
    service, plan, usage, expected_percent
):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan=plan, api_key="sk-sub",
        paygo_key="pg-wallet", balance_usd=30.0,
        subscription_remaining_usd=99.0, rpm_limit=20, concurrency=2,
    )
    service.app.state.http = FakeHttp(response=usage_response(usage))
    async with client(service) as http:
        tokens = await login(http, service)
        response = await http.get(
            DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])
        )
    assert response.status_code == 200
    payload = response.json()
    assert payload == {
        "email": EMAIL,
        "developer_enabled": True,
        "remaining_percent": expected_percent,
        "rpm_limit": 20,
        "concurrency": 2,
        "billing_mode": "subscription",
        "plan": plan,
    }
    call = service.app.state.http.get.await_args
    assert call.args[0] == "http://sub2api.test/v1/sub2api/synthos-usage"
    assert call.kwargs["headers"] == {
        "Authorization": "Bearer sk-sub",
        "X-SynthOS-Service": "fixture-admin",
    }
    assert call.kwargs["timeout"] == 3


@pytest.mark.parametrize(
    "failure",
    ["http_error", "status_500", "invalid_json", "inactive", "no_limited_windows"],
)
@async_test
async def test_status_usage_failure_never_exposes_sql_amounts_or_invents_a_percentage(service, failure):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="plus", api_key="sk-sub",
        paygo_key=None, balance_usd=3.0, subscription_remaining_usd=7.25,
    )
    if failure == "http_error":
        fake_http = FakeHttp(exc=httpx.ConnectError("usage down"))
    elif failure == "status_500":
        fake_http = FakeHttp(response=httpx.Response(500, json={"status": "error"}))
    elif failure == "invalid_json":
        fake_http = FakeHttp(response=httpx.Response(200, text="not-json"))
    elif failure == "inactive":
        fake_http = FakeHttp(response=usage_response({
            "status": "inactive",
            "windows": [{"period": "week", "limit_usd": 10.0, "used_usd": 1.0}],
        }))
    else:
        fake_http = FakeHttp(response=usage_response({
            "status": "active",
            "windows": [
                {"period": "5h", "limit_usd": 1.0, "used_usd": 0.0},
                {"period": "day", "limit_usd": None, "used_usd": 0.0},
                {"period": "month", "limit_usd": 0, "used_usd": 0.0},
            ],
        }))
    service.app.state.http = fake_http
    async with client(service) as http:
        tokens = await login(http, service)
        response = await http.get(
            DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])
        )
    assert response.status_code == 200
    payload = response.json()
    assert not any("usd" in key for key in payload)
    assert payload.get("remaining_percent") is None
    assert payload["billing_mode"] == "subscription"
    assert payload["plan"] == "plus"


@pytest.mark.parametrize(
    "paygo_key,balance_usd,expect_fallback",
    [
        ("pg-key", 12.5, True),
        (None, 12.5, False),
        ("", 12.5, False),
        ("pg-key", 0.0, False),
    ],
)
@async_test
async def test_status_zero_subscription_never_exposes_wallet_amount(
    service, paygo_key, balance_usd, expect_fallback
):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="plus", api_key="sk-sub",
        paygo_key=paygo_key, balance_usd=balance_usd, subscription_remaining_usd=0.0,
    )
    service.app.state.http = FakeHttp(response=usage_response({
        "status": "active",
        "windows": [{"period": "month", "limit_usd": 10.0, "used_usd": 10.0}],
    }))
    async with client(service) as http:
        tokens = await login(http, service)
        response = await http.get(
            DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])
        )
    assert response.status_code == 200
    payload = response.json()
    assert not any("usd" in key for key in payload)
    assert payload["remaining_percent"] == 0
    assert payload["billing_mode"] == ("paygo" if expect_fallback else "subscription")
    assert bool(payload.get("paygo_fallback")) == expect_fallback


@async_test
async def test_status_sql_fallback_zero_uses_wallet_with_paygo(service):
    service.pool.fetchrow.return_value = make_grant(
        route_kind="subscription", plan="plus", api_key="sk-sub",
        paygo_key="pg-key", balance_usd=4.2, subscription_remaining_usd=0.0,
    )
    service.app.state.http = FakeHttp(exc=httpx.ConnectError("usage down"))
    async with client(service) as http:
        tokens = await login(http, service)
        response = await http.get(
            DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])
        )
    assert response.status_code == 200
    payload = response.json()
    assert payload["remaining_percent"] == 0
    assert not any("usd" in key for key in payload)
    assert payload["billing_mode"] == "paygo"
    assert payload["paygo_fallback"] is True


def test_subscription_percent_from_usage_edges():
    f = desktop_auth.subscription_percent_from_usage
    assert f(None) is None
    assert f({"status": "inactive", "windows": [{"period": "week", "limit_usd": 10, "used_usd": 1}]}) is None
    assert f({"status": "active", "windows": []}) is None
    assert f({"status": "active", "windows": "bad"}) is None
    assert f({
        "status": "active",
        "windows": [
            {"period": "5h", "limit_usd": 1, "used_usd": 0},
            {"period": "day", "limit_usd": None},
            {"period": "week", "limit_usd": 0, "used_usd": 0},
            {"period": "month", "limit_usd": True, "used_usd": 1},
        ],
    }) is None
    assert f({
        "status": "active",
        "windows": [
            {"period": "week", "limit_usd": 10, "used_usd": "bad"},
            {"period": "month", "limit_usd": 20, "used_usd": 25},
            {"period": "day", "limit_usd": 5, "used_usd": 1},
        ],
    }) == 0.0
    assert f({
        "status": "active",
        "windows": [
            {"period": "week", "limit_usd": 10, "used_usd": 2.5},
            {"period": "month", "limit_usd": 20, "used_usd": 12.5},
        ],
    }) == 37.5
    assert f({"status": "active", "windows": [{"period": "day", "limit_usd": 1, "used_usd": 0.45}]}) == 55
    assert f({"status": "active", "windows": [{"period": "day", "limit_usd": 5, "used_usd": "bad"}]}) is None
    assert f({"status": "active", "windows": [{"period": "day", "limit_usd": 2, "used_usd": 1},
                                              {"period": "week", "limit_usd": 100, "used_usd": 97}]}) == 3


# ---------------------------------------------------------------------------
# 6. /v1/ error response normalization
# ---------------------------------------------------------------------------

def test_normalize_desktop_error_flat_429_and_403():
    headers = httpx.Headers({
        "Retry-After": "42",
        "X-Request-Id": "req-123",
        "X-Client-Request-Id": "client-9",
        "X-Unrelated": "drop-me",
    })
    response = desktop_auth.normalize_desktop_error(
        429,
        b'{"code":"USAGE_LIMIT_EXCEEDED","message":"Daily usage limit exceeded"}',
        headers,
    )
    assert response.status_code == 429
    body_429 = json.loads(response.body)
    assert body_429["error"]["type"] == "rate_limit_error"
    assert body_429["error"]["code"] == "USAGE_LIMIT_EXCEEDED"
    assert "Daily usage limit exceeded" in body_429["error"]["message"]
    assert response.headers["retry-after"] == "42"
    assert response.headers["x-request-id"] == "req-123"
    assert response.headers["x-client-request-id"] == "client-9"
    assert "x-unrelated" not in response.headers

    # Handler-level equality check returns 403 billing_error; normalize to 429 USAGE_LIMIT_EXCEEDED for 0.2.0
    billing_403 = desktop_auth.normalize_desktop_error(
        403,
        b'{"error":{"message":"daily usage limit exceeded","type":"billing_error","code":"billing_error"}}',
        httpx.Headers({"X-Request-Id": "req-eq"}),
    )
    assert billing_403.status_code == 429
    billing_body = json.loads(billing_403.body)
    assert billing_body["error"]["type"] == "rate_limit_error"
    assert billing_body["error"]["code"] == "USAGE_LIMIT_EXCEEDED"
    assert "daily usage limit exceeded" in billing_body["error"]["message"]
    assert billing_403.headers["x-request-id"] == "req-eq"

    response = desktop_auth.normalize_desktop_error(
        403,
        b'{"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}',
        httpx.Headers(),
    )
    assert response.status_code == 403
    assert json.loads(response.body) == {
        "error": {
            "message": "Insufficient account balance",
            "type": "permission_error",
            "code": "INSUFFICIENT_BALANCE",
        }
    }


def test_normalize_desktop_error_keeps_nested_error_shape():
    raw = json.dumps({
        "error": {
            "message": "Existing message",
            "type": "invalid_request_error",
            "code": "existing_code",
            "param": "model",
        }
    }).encode()
    response = desktop_auth.normalize_desktop_error(
        400, raw, httpx.Headers({"X-Request-Id": "req-nested"})
    )
    assert response.status_code == 400
    assert json.loads(response.body) == {
        "error": {
            "message": "Existing message",
            "type": "invalid_request_error",
            "code": "existing_code",
            "param": "model",
        }
    }
    assert response.headers["x-request-id"] == "req-nested"

    inferred = desktop_auth.normalize_desktop_error(
        429, b'{"error":{"message":"Throttled"}}', httpx.Headers()
    )
    assert json.loads(inferred.body) == {
        "error": {"message": "Throttled", "type": "rate_limit_error", "code": "rate_limit_error"}
    }
    assert desktop_auth.normalize_desktop_error(429, b"not-json", httpx.Headers()) is None
    assert desktop_auth.normalize_desktop_error(429, b"[1,2]", httpx.Headers()) is None


class FakeErrorUpstream:
    def __init__(self, status, payload, headers=None):
        self.status_code = status
        self.is_success = False
        self._body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        merged = {"content-type": "application/json"}
        merged.update(headers or {})
        self.headers = httpx.Headers(merged)
        self.closed = False

    async def aread(self):
        return self._body

    async def aclose(self):
        self.closed = True


@pytest.mark.parametrize("route_kind", ["subscription", "paygo"])
@async_test
async def test_v1_error_normalization_end_to_end_and_slot_release(
    service, monkeypatch, route_kind
):
    service.pool.fetchrow.return_value = make_grant(
        route_kind=route_kind, plan="ultra", paygo_key="pg-key",
        concurrency=1, rpm_limit=20,
    )
    upstreams = [
        FakeErrorUpstream(
            429,
            {"code": "USAGE_LIMIT_EXCEEDED", "message": "Daily usage limit exceeded"},
            {"Retry-After": "17", "X-Request-Id": "req-429"},
        ),
        FakeErrorUpstream(
            403,
            {"code": "INSUFFICIENT_BALANCE", "message": "Insufficient account balance"},
            {"X-Request-Id": "req-403"},
        ),
        FakeErrorUpstream(
            400,
            {"error": {
                "message": "Existing message",
                "type": "invalid_request_error",
                "code": "existing_code",
            }},
            {"X-Request-Id": "req-400"},
        ),
    ]
    seen_upstreams = []

    async def fake_send(request, path, api_key, body, **kwargs):
        upstream = upstreams.pop(0)
        seen_upstreams.append(upstream)
        return upstream

    monkeypatch.setattr(gateway, "send_model", fake_send)
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])

        first = await http.get(DEVELOPER + "models", headers=headers)
        assert first.status_code == 429
        first_err = first.json()["error"]
        assert first_err["type"] == "rate_limit_error"
        assert first_err["code"] == "USAGE_LIMIT_EXCEEDED"
        assert "Daily usage limit exceeded" in first_err["message"]
        assert first.headers["retry-after"] == "17"
        assert first.headers["x-request-id"] == "req-429"
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0

        second = await http.get(DEVELOPER + "models", headers=headers)
        assert second.status_code == 403
        assert second.json() == {
            "error": {
                "message": "Insufficient account balance",
                "type": "permission_error",
                "code": "INSUFFICIENT_BALANCE",
            }
        }
        assert second.headers["x-request-id"] == "req-403"
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0

        third = await http.get(DEVELOPER + "models", headers=headers)
        assert third.status_code == 400
        assert third.json() == {
            "error": {
                "message": "Existing message",
                "type": "invalid_request_error",
                "code": "existing_code",
            }
        }
        assert third.headers["x-request-id"] == "req-400"
        assert len(service.redis.read(KEY_PREFIX + "conc:123") or {}) == 0
    assert [upstream.closed for upstream in seen_upstreams] == [True, True, True]


@pytest.mark.parametrize("period", ["day", "week", "month", "sql"])
@async_test
async def test_status_turn_refresh_keeps_subcent_amounts_private(service, period):
    grant = make_grant(
        route_kind="subscription", plan="plus", api_key="sk-sub", paygo_key="pg-wallet",
        balance_usd=0.03499, subscription_remaining_usd=0.01,
    )
    service.pool.fetchrow.return_value = grant

    def set_usage(used):
        if period == "sql":
            service.app.state.http = FakeHttp(exc=httpx.ConnectError("unavailable"))
        else:
            service.app.state.http = FakeHttp(response=usage_response({
                "status": "active", "windows": [{"period": period, "limit_usd": 5, "used_usd": used}],
            }))

    async with client(service) as http:
        headers = auth((await login(http, service))["access_token"])

        async def status():
            response = await http.get(DEVELOPER + "desktop/status", headers=headers)
            assert response.status_code == 200
            return response.json()

        set_usage(4.99)
        before = await status()
        if period == "sql":
            assert before.get("remaining_percent") is None
        else:
            assert before["remaining_percent"] == 0 and before["under_one_percent"] is True
        assert before["billing_mode"] == "subscription"
        assert not any("usd" in key for key in before)

        # A billing-mode change is immediately visible without publishing the wallet amount.
        service.pool.fetchrow.return_value = dict(grant, balance_usd=0.034912, subscription_remaining_usd=0)
        set_usage(5.00004)
        fallback = await status()
        assert fallback["plan"] == "plus"
        assert fallback["billing_mode"] == "paygo"
        assert fallback["paygo_fallback"] is True
        assert fallback["remaining_percent"] == 0 and not fallback.get("under_one_percent")
        assert not any("usd" in key for key in fallback)

        service.pool.fetchrow.return_value = dict(grant, balance_usd=0.034912, subscription_remaining_usd=0.00001)
        set_usage(4.99999)
        reset = await status()
        assert reset["billing_mode"] == "subscription"
        assert not reset.get("paygo_fallback")
        if period == "sql":
            assert reset.get("remaining_percent") is None
        else:
            assert reset["remaining_percent"] == 0 and reset["under_one_percent"] is True
        assert not any("usd" in key for key in reset)


@pytest.mark.parametrize("endpoint,fields", [
    ("responses", {"input": "Reply OK.", "max_output_tokens": 16}),
    ("responses", {"input": "Reply OK.", "max_output_tokens": 160, "instructions": "Only once",
                   "tools": [{"type": "function", "name": "sample", "parameters": {"type": "object"}}]}),
    ("chat/completions", {"messages": [{"role": "user", "content": "Reply OK."}],
                          "max_tokens": 160, "max_completion_tokens": 160}),
])
@async_test
async def test_paid_desktop_request_is_forwarded_verbatim(service, endpoint, fields):
    service.pool.fetchrow.return_value = make_grant(route_kind="subscription", plan="plus", paygo_key="pg-wallet")
    service.app.state.keys = SimpleNamespace(pool=SimpleNamespace(fetchval=AsyncMock(return_value=False)))
    service.app.state.claude_config = gateway.ClaudeConfig.load({})
    body = json.dumps({"model": "gpt-6.2-sol", "stream": False, **fields}, indent=2).encode()
    seen = []

    def upstream(request):
        seen.append(request)
        return httpx.Response(200, stream=httpx.ByteStream(b'{}'), headers={"content-type": "application/json"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_http:
        service.app.state.http = upstream_http
        async with client(service) as http:
            headers = auth((await login(http, service))["access_token"])
            response = await http.post(DEVELOPER + endpoint, headers={**headers, "Content-Type": "application/json"},
                                       content=body)
            assert response.status_code == 200
    assert len(seen) == 1
    assert seen[0].url.path == "/v1/" + endpoint
    assert seen[0].content == body
    assert seen[0].headers["x-synthos-paygo-key"] == "pg-wallet"


@pytest.mark.parametrize("model", ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.1-terra", "gpt-6-luna"])
@pytest.mark.parametrize("with_tools", [False, True])
@pytest.mark.parametrize("workspace,eol", [
    ("/Users/example/Documents/工作区", "\n"), (r"C:\Users\example\Documents\工作区", "\r\n"),
])
@async_test
async def test_desktop_codex_base_prompt_is_sent_once(service, model, with_tools, workspace, eol):
    base = "You are Codex, an agent\nwith a quote \" and 中文.".replace("\n", eol)
    service.pool.fetchrow.return_value = make_grant(route_kind="subscription", plan="plus", paygo_key="pg-wallet")
    service.app.state.keys = SimpleNamespace(pool=SimpleNamespace(fetchval=AsyncMock(return_value=False)))
    service.app.state.claude_config = gateway.ClaudeConfig.load({})
    tools = [{"type": "additional_tools", "role": "developer", "id": "at_1", "tools": []}] if with_tools else []
    prompt = {"type": "message", "role": "developer", "id": "msg_1", "content": [{"type": "input_text", "text": base}]}
    extra = {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": workspace}]}
    user = {"role": "user", "content": "Reply OK."}
    payload = {"model": model, "stream": True, "input": [*tools, prompt, extra, user],
               "reasoning": {"effort": "low"}, "max_output_tokens": 160}
    seen = []

    def upstream(request):
        seen.append(request)
        return httpx.Response(200, stream=httpx.ByteStream(b'{}'), headers={"content-type": "application/json"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as upstream_http:
        service.app.state.http = upstream_http
        async with client(service) as http:
            headers = auth((await login(http, service))["access_token"])
            response = await http.post(DEVELOPER + "responses", headers=headers, json=payload)
            assert response.status_code == 200
    assert len(seen) == 1
    # The prompt stays in input, where the cache covers it, and instructions is not left for Sub2API to fill.
    assert json.loads(seen[0].content) == dict(payload, instructions="You are Codex.")
    assert seen[0].headers["x-synthos-paygo-key"] == "pg-wallet"
