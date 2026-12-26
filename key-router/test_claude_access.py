import asyncio
from dataclasses import replace
from datetime import datetime
from os import environ
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import FastAPI, HTTPException, Request
import asyncpg
import httpx
from redis.asyncio import Redis

from app import forward_model
from onboarding import router as onboarding_router
from claude_access import (
    ClaudeConfig, ClaudeStore, FALLBACK_HEADER, FIVE_HOURS_MS, KEY_PREFIX, TOKYO,
    UPSTREAM_STATUS, context_size, encode, month_window, prepare_payload,
)

MODEL = "claude-fixture"
CONFIG = ClaudeConfig.load({"CLAUDE_UPSTREAM_MODELS": MODEL, "CLAUDE_UPSTREAM_API_KEY": "fixture"})
PAYLOAD = {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}


class ClaudeContextTests(unittest.TestCase):
    def test_defaults_and_model_guard(self):
        defaults = ClaudeConfig.load({})
        self.assertEqual(
            (defaults.annual_month, defaults.annual_window,
             defaults.concurrency, defaults.queue_ms, defaults.history, defaults.context,
             defaults.breaker_seconds, defaults.fallback),
            (200, 6, 1, 15000, 8, 12000, 900, "gpt-6.2-sol"),
        )
        self.assertTrue(defaults.matches(" Claude-Sonnet "))
        with self.assertRaises(ValueError):
            ClaudeConfig.load({"CLAUDE_UPSTREAM_MAX_CONCURRENCY": "2"})
        with self.assertRaises(ValueError):
            ClaudeConfig.load({"CLAUDE_FALLBACK_MODEL": MODEL})

    def test_only_annual_catalogue_even_with_stale_trial_setting(self):
        config = ClaudeConfig.load({"CLAUDE_UPSTREAM_MODELS": MODEL, "CLAUDE_UPSTREAM_API_KEY": "fixture",
                                    "MONTHLY_CLAUDE_TRIAL_LIMIT": "3"})
        for tier in (None, "monthly", "unknown"):
            with self.subTest(tier=tier):
                self.assertEqual(config.catalogue(tier), [])
        self.assertEqual([r["id"] for r in config.catalogue("annual")], [MODEL])

    def test_clips_old_turn_without_splitting_tool_calls(self):
        messages = [
            {"role": "system", "content": "system"},
            {"role": "user", "content": "old"},
            {"role": "assistant", "tool_calls": [{"id": "old", "function": {"name": "fetch", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "old", "content": "old result"},
            {"role": "user", "content": "new"},
            {"role": "assistant", "tool_calls": [{"id": "new", "function": {"name": "fetch", "arguments": "{}"}}]},
            {"role": "tool", "tool_call_id": "new", "content": "new result"},
        ]
        config = replace(CONFIG, history=4, context=1024)
        adapted = prepare_payload({"messages": messages, "max_completion_tokens": 8000}, "chat/completions", MODEL, config)
        self.assertEqual(adapted["messages"], messages[:1] + messages[-3:])
        output = adapted.pop("max_completion_tokens")
        self.assertLessEqual(context_size(adapted) + output, config.context)

    def test_oversized_user_text_and_unbounded_context_are_rejected(self):
        for draft, path, status in (
            ({"messages": [{"role": "user", "content": "字" * 1000}]}, "chat/completions", 413),
            ({"input": "hi", "previous_response_id": "resp_old"}, "responses", 400),
            ({"input": [{"role": "user", "content": [{"type": "input_image", "image_url": "http://photo"}]}]}, "responses", 400),
        ):
            with self.subTest(path=path, status=status), self.assertRaises(HTTPException) as error:
                prepare_payload(draft, path, MODEL, replace(CONFIG, context=1024))
            self.assertEqual(error.exception.status_code, status)

    def test_tokyo_month_and_responses_token_field(self):
        month, end = month_window(datetime(2026, 12, 31, 23, 59, tzinfo=TOKYO))
        self.assertEqual(month, "202612")
        self.assertEqual(datetime.fromtimestamp(end / 1000, TOKYO), datetime(2027, 1, 1, tzinfo=TOKYO))
        adapted = prepare_payload({"input": "hi", "max_output_tokens": 10}, "responses", MODEL, CONFIG)
        self.assertEqual(adapted["input"], [{"role": "user", "content": "hi"}])
        self.assertEqual(adapted["max_output_tokens"], 128)
        self.assertFalse(adapted["store"])


@unittest.skipUnless(environ.get("SYNTHOS_CLAUDE_TEST_REDIS_URL"), "requires an isolated Redis instance")
class ClaudeGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.redis = Redis.from_url(environ["SYNTHOS_CLAUDE_TEST_REDIS_URL"], decode_responses=True)
        self.addAsyncCleanup(self.redis.aclose)
        self.pool = SimpleNamespace(fetchrow=AsyncMock(), fetchval=AsyncMock(return_value=False))
        self.user_id = uuid4().int % 100_000_000
        self.member("annual")
        self.config = replace(CONFIG, queue_ms=90, annual_month=2, annual_window=1)
        self.store = ClaudeStore(self.redis, self.config)
        self.calls = []
        self.provider_status = 200
        self.provider_stream = None
        self.provider_marker = True
        self.store.lock += str(self.user_id)
        self.store.breaker += str(self.user_id)
        self.no_disconnect = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
        self.service = FastAPI()
        self.service.state.upstream = "http://upstream"
        self.service.state.synthos_admin = "service-token"
        self.service.state.keys = SimpleNamespace(pool=self.pool)
        self.service.state.claude_config = self.config
        self.service.state.claude_store = self.store
        self.upstream = httpx.AsyncClient(transport=httpx.MockTransport(self.service_reply))
        self.addAsyncCleanup(self.upstream.aclose)
        self.service.state.http = self.upstream
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.service), base_url="http://router")
        self.addAsyncCleanup(self.client.aclose)

        @self.service.api_route("/v1/{path:path}", methods=["GET", "POST"])
        async def endpoint(request: Request, path: str):
            return await forward_model(request, "/v1/" + path, "personal-key", params={},
                                       service_token="service-token", check_trial=True)

    def member(self, tier):
        self.pool.fetchrow.return_value = {"user_id": self.user_id, "tier": tier} if tier else None

    async def service_reply(self, request):
        payload = await request.aread()
        self.calls.append((request.url.path, payload, request.headers["authorization"]))
        headers = {"content-type": "application/json"}
        if request.url.path.startswith("/synthos-claude/"):
            if self.provider_status in {401, 403, 429} and self.provider_marker:
                headers[UPSTREAM_STATUS] = str(self.provider_status)
            if self.provider_stream:
                headers["content-type"] = "text/event-stream"
                return httpx.Response(200, headers=headers, stream=self.provider_stream)
            return httpx.Response(self.provider_status, headers=headers, stream=httpx.ByteStream(b"{}"))
        if request.url.path.endswith("/models"):
            models = {"data": [{"id": "gpt-6.2-sol"}, {"id": "claude-unapproved"}]}
            headers.update({"x-request-id": "gateway-request", "x-client-request-id": "client-request"})
            return httpx.Response(200, headers=headers, stream=httpx.ByteStream(encode(models)))
        return httpx.Response(200, headers=headers, stream=httpx.ByteStream(b"{}"))

    async def post(self, payload=PAYLOAD, path="chat/completions"):
        return await self.client.post("/v1/" + path, json=payload)

    async def test_free_denial_and_paid_scoped_catalogue(self):
        self.member(None)
        response = await self.post()
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["error"]["code"], "claude_plan_required")
        self.assertEqual(self.calls, [])
        self.assertEqual((await self.client.get("/v1/models")).json()["data"], [{"id": "gpt-6.2-sol"}])
        self.member("monthly")
        self.assertEqual((await self.client.get("/v1/models")).json()["data"], [{"id": "gpt-6.2-sol"}])
        self.member("annual")
        catalogue = await self.client.get("/v1/models")
        self.assertEqual(catalogue.headers["x-request-id"], "gateway-request")
        self.assertEqual(catalogue.headers["x-client-request-id"], "client-request")
        models = catalogue.json()["data"]
        self.assertEqual(models[1]["id"], MODEL)
        self.assertEqual(models[1]["synthos_claude_benefit"]["tier"], "annual")

    async def test_nonannual_claude_rejected_before_fallback_or_quota(self):
        for tier in ("monthly", "unknown", None):
            self.member(tier)
            for path, payload in (
                ("chat/completions", PAYLOAD),
                ("responses", {"model": MODEL, "input": "hi"}),
                ("chat/completions", {"model": MODEL, "messages": [{"role": "user", "content": "字" * 5000}]}),
            ):
                with self.subTest(tier=tier, path=path):
                    result = await self.post(payload, path)
                    self.assertEqual(result.status_code, 403)
                    self.assertEqual(result.json()["error"]["code"], "claude_plan_required")
                    self.assertIn("Ultra", result.json()["error"]["message"])
                    self.assertNotIn("试用", result.json()["error"]["message"])
                    self.assertNotIn(FALLBACK_HEADER, result.headers)
        self.assertEqual(self.calls, [])
        self.assertFalse(await self.redis.exists(f"{KEY_PREFIX}user:{self.user_id}:monthly:trial"))

    async def test_annual_right_lost_while_queued_refunds_the_slot(self):
        self.pool.fetchrow.side_effect = [
            {"user_id": self.user_id, "tier": "annual"},
            {"user_id": self.user_id, "tier": "monthly"},
        ]
        self.assertEqual((await self.post()).status_code, 403)
        self.assertFalse(await self.redis.exists(self.store.lock))
        self.assertEqual(await self.redis.zcard(f"{KEY_PREFIX}user:{self.user_id}:annual:5h"), 0)
        self.assertEqual(self.calls, [])

    async def test_oversized_context_falls_back_before_reserving_quota(self):
        text = "字" * 5000
        result = await self.post({"model": MODEL, "messages": [{"role": "user", "content": text}]})
        self.assertEqual(result.headers[FALLBACK_HEADER], "context_limit")
        self.assertEqual(len(self.calls), 1)
        path, payload, key = self.calls[0]
        self.assertEqual((path, key), ("/v1/chat/completions", "Bearer personal-key"))
        self.assertIn(b'"model":"gpt-6.2-sol"', payload)
        self.assertIn(text.encode(), payload)
        self.assertEqual(await self.redis.zcard(f"{KEY_PREFIX}user:{self.user_id}:annual:5h"), 0)
        self.assertFalse(await self.redis.exists(self.store.lock))

    async def test_annual_rolling_window_and_month_cap(self):
        self.assertEqual((await self.post()).status_code, 200)
        blocked = await self.post()
        self.assertEqual(blocked.headers[FALLBACK_HEADER], "annual_window")
        short_key = f"{KEY_PREFIX}user:{self.user_id}:annual:5h"
        seconds, micros = await self.redis.time()
        old = seconds * 1000 + micros // 1000 - FIVE_HOURS_MS - 1
        await self.redis.zadd(short_key, {await self.redis.zrandmember(short_key): old})
        self.assertNotIn(FALLBACK_HEADER, (await self.post()).headers)
        self.assertEqual((await self.post()).headers[FALLBACK_HEADER], "annual_month")

    async def test_429_401_403_trip_and_refund_the_attempt(self):
        for status in (429, 401, 403):
            with self.subTest(status=status):
                self.provider_status = status
                switched = await self.post()
                self.assertEqual(switched.headers[FALLBACK_HEADER], "circuit_open")
                self.assertGreater(await self.redis.ttl(self.store.breaker), 0)
                count = len(self.calls)
                self.assertEqual((await self.post()).headers[FALLBACK_HEADER], "circuit_open")
                self.assertEqual(len(self.calls), count + 1)
                self.assertEqual(self.calls[-1][0], "/v1/chat/completions")
                await self.redis.delete(self.store.breaker)
        self.provider_status = 200
        self.assertNotIn(FALLBACK_HEADER, (await self.post()).headers)

    async def test_local_429_does_not_open_upstream_circuit(self):
        self.provider_status = 429
        self.provider_marker = False
        self.assertEqual((await self.post()).headers[FALLBACK_HEADER], "upstream_unavailable")
        self.assertFalse(await self.redis.exists(self.store.breaker))

    async def test_shared_concurrency_held_until_sse_finishes(self):
        started = asyncio.Event()
        finish = asyncio.Event()

        class Stream(httpx.AsyncByteStream):
            async def __aiter__(self):
                started.set()
                yield b"data: {\"choices\": []}\n\n"
                await finish.wait()
                yield b"data: [DONE]\n\n"

        self.provider_stream = Stream()
        task = asyncio.create_task(self.post())
        try:
            await asyncio.wait_for(started.wait(), 3)
            other_store = ClaudeStore(self.redis, self.config)
            other_store.lock, other_store.breaker = self.store.lock, self.store.breaker
            _, reason = await other_store.admit(self.no_disconnect, self.user_id + 1)
            self.assertEqual(reason, "queue_timeout")
            self.assertTrue(await self.redis.exists(self.store.lock))
        finally:
            finish.set()
            self.assertEqual((await asyncio.wait_for(task, 3)).status_code, 200)
        self.assertFalse(await self.redis.exists(self.store.lock))

    async def test_stream_error_after_content_opens_circuit_without_replaying(self):
        class Stream(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b"data: {\"choices\": []}\n\n: synthos-claude-up"
                yield b"stream-status=429\n\ndata: {\"error\": {\"type\": \"rate_limit_error\"}}\n\n"

        self.provider_stream = Stream()
        self.assertEqual((await self.post()).status_code, 200)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(await self.redis.get(self.store.breaker), "429")

    async def test_ordinary_json_passes_through_and_duplicate_model_is_rejected(self):
        sent = b'{ "model":"gpt-other", "messages":[], "reasoning_effort":"medium" }'
        ordinary = await self.client.post("/v1/chat/completions", content=sent)
        self.assertEqual(ordinary.status_code, 200)
        self.assertEqual(self.calls[-1][1:], (sent, "Bearer personal-key"))
        forged = b'{ "model":"gpt-other", "model":"claude-fixture", "messages":[] }'
        self.assertEqual((await self.client.post("/v1/chat/completions", content=forged)).status_code, 400)
        self.assertEqual(len(self.calls), 1)


class ClaudeOfferTests(unittest.IsolatedAsyncioTestCase):
    async def test_offer_suppresses_legacy_combined_badge_and_exposes_annual(self):
        service = FastAPI()
        service.include_router(onboarding_router)
        service.state.synthos_web = "web-fixture"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=service), base_url="http://router") as client:
            for config, annual in [(CONFIG, True), (ClaudeConfig.load({}), False)]:
                service.state.claude_config = config
                response = await client.get("/internal/synthos/claude-benefit",
                                            headers={"x-synthos-service": "web-fixture"})
                self.assertEqual(response.status_code, 200)
                offer = response.json()["data"]
                self.assertEqual(offer["monthly_trial"], 0)
                self.assertFalse(offer["enabled"])
                self.assertIs(offer["annual_enabled"], annual)


@unittest.skipUnless(environ.get("SYNTHOS_PROFIT_REPORT_TEST_DSN"), "requires a disposable migrated database")
class ClaudeMembershipTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_active_ultra_entitles_user_across_billing_keys(self):
        db = await asyncpg.connect(environ["SYNTHOS_PROFIT_REPORT_TEST_DSN"])
        self.addAsyncCleanup(db.close)
        self.assertEqual(await db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = db.transaction()
        await tx.start()

        async def rollback():
            await tx.rollback()

        self.addAsyncCleanup(rollback)
        uid = await db.fetchval("""
            INSERT INTO users(email,password_hash,role) VALUES ('claude@example.test','fixture','test') RETURNING id
        """)
        await db.execute("""
            INSERT INTO groups(id, name, platform, subscription_type)
            VALUES (4,'Mini','openai','subscription'), (5,'Plus','openai','subscription'),
                   (6,'Pro','openai','subscription'), (7,'Developer API','openai','standard'),
                   (8,'Ultra','openai','subscription')
        """)
        await db.execute("INSERT INTO api_keys(user_id,group_id,key,name) VALUES($1,7,'fixture','fixture')", uid)
        query = "SELECT tier FROM public.synthos_claude_membership('fixture')"
        self.assertIsNone(await db.fetchval(query))
        for group in (4, 5, 6, 8):
            await db.execute("""
                INSERT INTO user_subscriptions(user_id,group_id,starts_at,expires_at,status)
                VALUES ($1,$2,now()-interval '1 minute',now()+interval '1 day','active')
            """, uid, group)
            self.assertEqual(await db.fetchval(query), "annual" if group == 8 else None)
        await db.execute("UPDATE api_keys SET expires_at=now() WHERE user_id=$1", uid)
        self.assertIsNone(await db.fetchval(query))
        await db.execute("UPDATE api_keys SET expires_at=NULL WHERE user_id=$1", uid)
        await db.execute("UPDATE user_subscriptions SET expires_at=now() WHERE user_id=$1 AND group_id=8", uid)
        self.assertIsNone(await db.fetchval(query))
