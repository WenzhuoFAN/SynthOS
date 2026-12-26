import asyncio
from base64 import urlsafe_b64encode
from collections import defaultdict
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import FastAPI
import httpx
import pytest
from redis.exceptions import WatchError

import app as gateway
import desktop_auth
from desktop_auth import DesktopGrantCache, DesktopStore, KEY_PREFIX, token_key


class MemoryRedis:
    """Minimal async Redis with expirations and optimistic transaction conflicts."""

    def __init__(self):
        self.data = {}
        self.expires = {}
        self.versions = defaultdict(int)
        self.now = 0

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
            return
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
        elif name == "sadd":
            self.data[key] = set(value or ()) | set(args)
        elif name == "srem":
            self.data[key] = set(value or ()) - set(args)
        elif name == "zadd":
            self.data[key] = dict(value or {}, **args[0])
        elif name == "zrem":
            self.data[key] = {member: score for member, score in (value or {}).items() if member not in args}
        elif name == "zremrangebyscore":
            self.data[key] = {member: score for member, score in (value or {}).items() if score > args[1]}
        else:
            raise AssertionError(name)
        self.versions[key] += 1
        return self.data.get(key)

    async def get(self, key):
        return self.read(key)

    async def set(self, key, value, **kwargs):
        return self.command("set", key, value, **kwargs)

    async def zrem(self, key, *members):
        return self.command("zrem", key, *members)

    def pipeline(self, transaction=True):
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

    def multi(self):
        self.in_transaction = True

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
GRANT = {"user_id": 123, "api_key": "sk-fixture", "paygo_key": None, "enabled": True,
         "route_kind": "developer", "plan": "developer", "rpm_limit": 20,
         "concurrency": 2, "balance_usd": 10.5, "subscription_remaining_usd": None,
         "user_status": "active", "native_subscription_id": None, "deny_reason": None}


@pytest.fixture
def service():
    redis = MemoryRedis()
    pool = SimpleNamespace(fetchrow=AsyncMock(return_value=GRANT.copy()))
    app = FastAPI()
    app.state.desktop_store = DesktopStore(redis)
    app.state.desktop_grants = DesktopGrantCache(pool)
    app.state.synthos_web = SERVICE["X-SynthOS-Service"]
    app.state.synthos_admin = "fixture-admin"
    app.state.router_token = b"fixture-router"
    app.include_router(desktop_auth.router)
    app.add_api_route(DEVELOPER + "{path:path}", gateway.developer_proxy, methods=["GET", "POST"])
    app.add_api_route("/v1/{path:path}", gateway.proxy, methods=["GET", "POST"])
    return SimpleNamespace(app=app, redis=redis, pool=pool, user=str(uuid4()))


def async_test(function):
    # Run async tests without requiring pytest-asyncio.
    from functools import wraps

    @wraps(function)
    def runner(*args, **kwargs):
        return asyncio.run(function(*args, **kwargs))
    return runner


def client(service):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=service.app), base_url="http://router",
                             headers=SERVICE)


def authorization(service):
    return dict(webui_id=service.user, email="desktop@example.com", state="a" * 32,
                code_challenge=CHALLENGE, code_challenge_method="S256", redirect_uri=REDIRECT)


async def authorize(http, service, **overrides):
    body = authorization(service)
    body.update(overrides)
    return await http.post(INTERNAL + "authorize", json=body)


async def exchange(http, code, **overrides):
    payload = dict(grant_type="authorization_code", code=code, code_verifier=VERIFIER, redirect_uri=REDIRECT)
    payload.update(overrides)
    return await http.post(INTERNAL + "token", json=payload)


async def login(http, service):
    response = await authorize(http, service)
    assert response.status_code == 200
    response = await exchange(http, response.json()["code"])
    assert response.status_code == 200
    return response.json()


async def refresh(http, refresh_token):
    return await http.post(INTERNAL + "token", json={"grant_type": "refresh_token", "refresh_token": refresh_token})


def auth(token):
    return {"Authorization": "Bearer " + token}


def assert_error(response, code, status):
    assert response.status_code == status
    assert response.json()["error"]["code"] == code
    assert response.json()["error"]["type"] == code
    assert response.json()["error"]["message"]


@async_test
async def test_pkce_success_hash_only_and_audit(service, caplog):
    caplog.set_level("INFO", logger=desktop_auth.log.name)
    async with client(service) as http:
        response = await authorize(http, service)
        code = response.json()["code"]
        assert desktop_auth.CODE.fullmatch(code)
        assert service.redis.expires[token_key("code", code)] == 60
        response = await exchange(http, code)
        assert response.status_code == 200
        tokens = response.json()
        assert desktop_auth.ACCESS_TOKEN.fullmatch(tokens["access_token"])
        assert desktop_auth.REFRESH_TOKEN.fullmatch(tokens["refresh_token"])
        assert tokens["token_type"] == "Bearer"
        assert (tokens["expires_in"], tokens["refresh_expires_in"], tokens["email"]) == (1800, 2592000, "desktop@example.com")
        assert service.redis.expires[token_key("access", tokens["access_token"])] == 1800
        assert service.redis.expires[token_key("refresh", tokens["refresh_token"])] == 2592000
        assert service.redis.read(token_key("code", code)) is None
        for secret in (code, tokens["access_token"], tokens["refresh_token"], GRANT["api_key"]):
            assert secret not in repr(service.redis.data)
            assert secret not in caplog.text
        assert service.user in caplog.text and SERVICE["X-SynthOS-Client-IP"] in caplog.text
        assert "event=authorize" in caplog.text and "event=token" in caplog.text
        assert service.pool.fetchrow.await_count == 2
        service.pool.fetchrow.assert_awaited_with(desktop_auth.DESKTOP_KEY_LOOKUP, desktop_auth.UUID(service.user), tokens["email"])


@async_test
async def test_wrong_verifier_redirect_reuse_and_unknown_same_error(service):
    async with client(service) as http:
        code = (await authorize(http, service)).json()["code"]
        wrong = await exchange(http, code, code_verifier="B" * 43)
        assert_error(wrong, "invalid_grant", 400)
        assert (await exchange(http, code, redirect_uri="http://127.0.0.1:1024/callback")).json() == wrong.json()
        assert (await exchange(http, code)).status_code == 200
        assert (await exchange(http, code)).json() == wrong.json()
        assert (await exchange(http, "sdc-" + "z" * 43)).json() == wrong.json()


@async_test
async def test_expired_code(service):
    async with client(service) as http:
        code = (await authorize(http, service)).json()["code"]
        service.redis.now += 60
        assert_error(await exchange(http, code), "invalid_grant", 400)


@pytest.mark.parametrize("redirect", ["http://localhost:1024/callback", "http://127.0.0.2:1024/callback",
    "https://127.0.0.1:1024/callback", "http://127.0.0.1:1023/callback", "http://127.0.0.1:65536/callback",
    "http://127.0.0.1:1024/other", "http://127.0.0.1:1024/callback?x=1", "http://127.0.0.1:01024/callback"])
@async_test
async def test_invalid_redirect(service, redirect):
    async with client(service) as http:
        assert_error(await authorize(http, service, redirect_uri=redirect), "invalid_request", 400)


@pytest.mark.parametrize("port", [1024, 1099, 1100, 9999, 10000, 65535])
@async_test
async def test_valid_redirect_ports(service, port):
    async with client(service) as http:
        assert (await authorize(http, service, redirect_uri=f"http://127.0.0.1:{port}/callback")).status_code == 200


@pytest.mark.parametrize("overrides", [{"state": "a" * 15}, {"state": "a" * 129}, {"state": "?" * 32},
    {"code_challenge": "a" * 42}, {"code_challenge_method": "plain"}, {"webui_id": "invalid"}])
@async_test
async def test_invalid_authorization(service, overrides):
    async with client(service) as http:
        assert_error(await authorize(http, service, **overrides), "invalid_request", 400)


@async_test
async def test_refresh_rotation_and_old_refresh_reuse_revokes(service):
    async with client(service) as http:
        first = await login(http, service)
        response = await refresh(http, first["refresh_token"])
        assert response.status_code == 200
        second = response.json()
        assert first["refresh_token"] != second["refresh_token"] and first["access_token"] != second["access_token"]
        assert service.redis.read(token_key("refresh", first["refresh_token"])) is None
        assert_error(await refresh(http, first["refresh_token"]), "invalid_grant", 400)
        assert_error(await refresh(http, second["refresh_token"]), "invalid_grant", 400)
        for tokens in (first, second):
            assert_error(await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
                         "invalid_desktop_token", 401)


@async_test
async def test_concurrent_code_exchange_and_refresh_reuse(service):
    async with client(service) as http:
        code = (await authorize(http, service)).json()["code"]
        responses = await asyncio.gather(exchange(http, code), exchange(http, code))
        assert sorted(response.status_code for response in responses) == [200, 400]
        first = next(response.json() for response in responses if response.status_code == 200)
        responses = await asyncio.gather(refresh(http, first["refresh_token"]), refresh(http, first["refresh_token"]))
        assert sorted(response.status_code for response in responses) == [200, 400]
        second = next(response.json() for response in responses if response.status_code == 200)
        assert_error(await refresh(http, second["refresh_token"]), "invalid_grant", 400)


@pytest.mark.parametrize("by_access", [True, False])
@async_test
async def test_logout_invalidates_all_tokens(service, by_access):
    async with client(service) as http:
        first = await login(http, service)
        second = (await refresh(http, first["refresh_token"])).json()
        headers, body = (auth(first["access_token"]), {}) if by_access else ({}, {"refresh_token": second["refresh_token"]})
        for _ in range(2):
            response = await http.post(INTERNAL + "logout", json=body, headers=headers)
            assert response.status_code == 200 and response.json() == {"ok": True}
        assert_error(await refresh(http, second["refresh_token"]), "invalid_grant", 400)
        for tokens in (first, second):
            assert_error(await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
                         "invalid_desktop_token", 401)
        assert not any(key.startswith(KEY_PREFIX + "session:") for key in service.redis.data)


@async_test
async def test_per_user_cap_evicts_oldest(service, monkeypatch):
    timestamps = iter(range(1000, 2000))
    monkeypatch.setattr(desktop_auth, "time", lambda: next(timestamps))
    async with client(service) as http:
        sessions = [await login(http, service) for _ in range(5)]
        service.redis.now += 60
        sessions.append(await login(http, service))
        assert len(service.redis.read(KEY_PREFIX + "user:" + service.user)) == 5
        assert_error(await refresh(http, sessions[0]["refresh_token"]), "invalid_grant", 400)
        assert_error(await http.get(DEVELOPER + "desktop/status", headers=auth(sessions[0]["access_token"])),
                     "invalid_desktop_token", 401)
        for tokens in sessions[1:]:
            assert (await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"]))).status_code == 200


@async_test
async def test_developer_not_enabled_authorize_token_and_refresh(service):
    async with client(service) as http:
        service.pool.fetchrow.return_value = None
        assert_error(await authorize(http, service), "DEVELOPER_API_NOT_ENABLED", 403)
        service.pool.fetchrow.return_value = GRANT
        code = (await authorize(http, service)).json()["code"]
        service.pool.fetchrow.return_value = dict(GRANT, enabled=False, api_key=None)
        assert_error(await exchange(http, code), "DEVELOPER_API_NOT_ENABLED", 403)
        service.pool.fetchrow.return_value = GRANT
        tokens = await login(http, service)
        service.pool.fetchrow.return_value = dict(GRANT, enabled=False, api_key=None)
        assert_error(await refresh(http, tokens["refresh_token"]), "DEVELOPER_API_NOT_ENABLED", 403)
        assert_error(await http.get(DEVELOPER + "desktop/status", headers=auth(tokens["access_token"])),
                     "DEVELOPER_API_NOT_ENABLED", 403)


@async_test
async def test_rate_limits(service):
    async with client(service) as http:
        for _ in range(5):
            assert (await authorize(http, service)).status_code == 200
        assert_error(await authorize(http, service), "desktop_rate_limited", 429)
        for _ in range(30):
            assert_error(await refresh(http, "bad"), "invalid_grant", 400)
        assert_error(await refresh(http, "bad"), "desktop_rate_limited", 429)
        other_headers = {"X-SynthOS-Client-IP": "192.0.2.5"}
        assert_error(await http.post(INTERNAL + "token", json={}, headers=other_headers), "invalid_grant", 400)
        service.redis.now += 60
        assert (await authorize(http, service)).status_code == 200
        assert_error(await refresh(http, "bad"), "invalid_grant", 400)


@async_test
async def test_routes_require_service_authentication(service):
    async with client(service) as http:
        for path in ("authorize", "token", "logout"):
            assert_error(await http.post(INTERNAL + path, headers={"X-SynthOS-Service": "wrong"}, json={}),
                         "invalid_service_identity", 403)


@async_test
async def test_desktop_proxy_status_expiry_and_cache(service, monkeypatch):
    stub = AsyncMock(return_value={"forwarded": True})
    monkeypatch.setattr(gateway, "forward_model", stub)
    clock = [0]
    monkeypatch.setattr(desktop_auth, "monotonic", lambda: clock[0])
    async with client(service) as http:
        tokens = await login(http, service)
        headers = auth(tokens["access_token"])
        response = await http.get(DEVELOPER + "models?client_version=0.172.0&token=discard", headers=headers)
        assert response.json() == {"forwarded": True}
        args, kwargs = stub.await_args
        assert args[1:] == ("/synthos-developer/v1/models", "sk-fixture")
        assert kwargs["params"] == {"client_version": "0.172.0"}
        assert kwargs["service_token"] == "fixture-admin"
        assert kwargs["developer"] is True
        assert kwargs["desktop_client"] is True
        assert kwargs["client_ip"] == "192.0.2.4"
        assert kwargs["paygo_key"] is None
        assert kwargs["check_trial"] is True
        assert callable(kwargs["on_close"])
        response = await http.get(DEVELOPER + "desktop/status", headers=headers)
        assert response.json() == {"email": "desktop@example.com", "developer_enabled": True, "balance_usd": 10.5,
                                   "rpm_limit": 20, "concurrency": 2, "billing_mode": "developer",
                                   "plan": "developer", "wallet_balance_usd": 10.5}
        assert stub.await_count == 1
        assert_error(await http.post(DEVELOPER + "embeddings", headers=headers, json={}), "unsupported_route", 404)
        assert_error(await http.get("/v1/models", headers=headers), "invalid_router_token", 401)
        service.pool.fetchrow.return_value = None
        clock[0] = 14
        assert (await http.get(DEVELOPER + "models", headers=headers)).status_code == 200
        clock[0] = 15
        assert_error(await http.get(DEVELOPER + "models", headers=headers), "DEVELOPER_API_NOT_ENABLED", 403)
        assert service.pool.fetchrow.await_count == 4
        service.redis.now += 1800
        assert_error(await http.get(DEVELOPER + "models", headers=headers), "invalid_desktop_token", 401)


@async_test
async def test_sk_proxy_regression(service, monkeypatch):
    stub = AsyncMock(return_value={"forwarded": True})
    monkeypatch.setattr(gateway, "forward_model", stub)
    async with client(service) as http:
        for method, path, params in [("GET", "models?client_version=1.2&token=discard", {"client_version": "1.2"}),
                                     ("POST", "responses?client_version=bad", {}), ("POST", "chat/completions", {})]:
            response = await http.request(method, DEVELOPER + path, headers=auth("sk-existing"))
            assert response.json() == {"forwarded": True}
            args, kwargs = stub.await_args
            assert args[1:] == ("/synthos-developer/v1/" + path.split("?")[0], "sk-existing")
            assert kwargs == {"params": params, "service_token": "fixture-admin", "developer": True,
                              "client_ip": "192.0.2.4", "check_trial": True}
        assert_error(await http.get(DEVELOPER + "desktop/status", headers=auth("sk-existing")), "unsupported_route", 404)
        assert_error(await http.post(DEVELOPER + "embeddings", headers=auth("sk-existing")), "unsupported_route", 404)
        assert_error(await http.get(DEVELOPER + "models", headers=auth("other")), "invalid_api_key", 401)
        assert service.pool.fetchrow.await_count == 0 and stub.await_count == 3


@async_test
async def test_session_refresh_ttl_and_unknown_token(service):
    async with client(service) as http:
        assert_error(await http.get(DEVELOPER + "models", headers=auth("sdt-" + "x" * 43)),
                     "invalid_desktop_token", 401)
        assert service.pool.fetchrow.await_count == 0
        first = await login(http, service)
        service.redis.now += desktop_auth.REFRESH_SECONDS - 1
        second = (await refresh(http, first["refresh_token"])).json()
        sid = service.redis.read(token_key("refresh", second["refresh_token"]))
        assert service.redis.expires[KEY_PREFIX + "session:" + sid] == service.redis.now + desktop_auth.REFRESH_SECONDS
        service.redis.now += desktop_auth.REFRESH_SECONDS
        assert_error(await refresh(http, second["refresh_token"]), "invalid_grant", 400)
        assert_error(await http.get(DEVELOPER + "models", headers=auth(second["access_token"])),
                     "invalid_desktop_token", 401)


@async_test
async def test_existing_and_fresh_desktop_sessions_sync_with_the_owning_account(service):
    async with client(service) as http:
        target = INTERNAL + "history-identity"
        # The original login request has no additional history flag.
        code = (await authorize(http, service)).json()["code"]
        tokens = (await exchange(http, code)).json()
        expected = {"webui_id": service.user, "email": "desktop@example.com"}
        response = await http.post(target, headers=auth(tokens["access_token"]), json={"webui_id": str(uuid4())})
        assert response.status_code == 200
        assert response.json() == expected
        assert response.headers["cache-control"] == "no-store"
        assert "history_read" not in tokens
        newer = (await refresh(http, tokens["refresh_token"])).json()
        assert "history_read" not in newer
        assert (await http.post(target, headers=auth(newer["access_token"]))).json() == expected
        await http.post(INTERNAL + "logout", headers=auth(newer["access_token"]))
        for old in (tokens, newer):
            assert_error(await http.post(target, headers=auth(old["access_token"])), "invalid_desktop_token", 401)


@async_test
async def test_history_requires_service_and_current_entitlement_without_billing_model_requests(service):
    async with client(service) as http:
        target = INTERNAL + "history-identity"
        code = (await authorize(http, service)).json()["code"]
        tokens = (await exchange(http, code)).json()
        headers = auth(tokens["access_token"])
        assert_error(await http.post(target, headers={**headers, "X-SynthOS-Service": "bad"}),
                     "invalid_service_identity", 403)
        for token in ["sk-fixture", tokens["refresh_token"], "", "sdt-" + "x" * 43]:
            assert_error(await http.post(target, headers=auth(token)), "invalid_desktop_token", 401)
        service.pool.fetchrow.return_value = {**GRANT, "enabled": False}
        assert_error(await http.post(target, headers=headers), "DEVELOPER_API_NOT_ENABLED", 403)
        service.pool.fetchrow.return_value = GRANT.copy()
        assert (await http.post(target, headers=headers)).status_code == 200
        assert not any("rate:model_rpm" in key or ":conc:" in key for key in service.redis.data)
        service.redis.now += desktop_auth.ACCESS_SECONDS
        assert_error(await http.post(target, headers=headers), "invalid_desktop_token", 401)
