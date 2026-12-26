import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import asyncpg
import httpx
from starlette.requests import Request

from app import forward_model
from trial_access import MODEL, trial_for_key


class TrialGatewayTests(unittest.IsolatedAsyncioTestCase):
    async def check(self, path, payload, *, trial=True, admin=False, lookup_error=None):
        db = AsyncMock()
        db.fetchval.return_value = trial
        db.fetchval.side_effect = lookup_error
        upstream = AsyncMock()
        state = SimpleNamespace(keys=SimpleNamespace(pool=db), http=upstream,
                                upstream="http://upstream.invalid", synthos_admin="fixture")
        body = json.dumps(payload).encode()
        request = Request({"type": "http", "method": "POST",
                           "headers": [(b"content-type", b"application/json")],
                           "app": SimpleNamespace(state=state)},
                          receive=AsyncMock(return_value={"type": "http.request", "body": body}))
        upstream.send.return_value = httpx.Response(200, content=b'{}')
        response = await forward_model(request, path, "fixture", params={}, service_token=None, check_trial=not admin)
        if response.status_code != 200:
            upstream.send.assert_not_called()
            return response.status_code, json.loads(response.body)["error"]["message"]
        sent = upstream.send.await_args.args[0]
        return 200, json.loads(await sent.aread())

    async def test_background_chat_and_responses_default_to_low(self):
        for prefix in ("/v1", "/synthos-developer/v1"):
            for path, expected in (("/chat/completions", {"reasoning_effort": "low"}),
                                   ("/responses", {"reasoning": {"effort": "low"}})):
                with self.subTest(prefix=prefix, path=path):
                    self.assertEqual(await self.check(prefix + path, {"model": MODEL}), (200, {"model": MODEL, **expected}))

    async def test_trial_denials_do_not_dispatch(self):
        for path, model, settings in (
            ("/v1/chat/completions", "gpt-6.2-astra", {}),
            ("/v1/chat/completions", MODEL, {"reasoning_effort": "high"}),
            ("/synthos-developer/v1/responses", MODEL, {"reasoning": {"effort": "medium"}}),
            ("/v1/images/generations", MODEL, {}),
        ):
            with self.subTest(path=path, model=model, settings=settings):
                status, error = await self.check(path, {"model": model, **settings})
                self.assertEqual(status, 403)
                self.assertIn("免费试用额度仅支持", error)

    async def test_paid_and_admin_keep_full_request(self):
        payload = {"model": "gpt-6.2-astra", "reasoning_effort": "xhigh", "stream": True}
        for admin in (False, True):
            self.assertEqual(await self.check("/v1/chat/completions", payload, trial=False, admin=admin),
                             (200, payload))

    async def test_database_outage_stops_dispatch(self):
        self.assertEqual((await self.check("/v1/responses", {"model": MODEL}, lookup_error=TimeoutError()))[0], 503)


@unittest.skipUnless(os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN"), "requires disposable migrated PostgreSQL")
class TrialBillingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = await asyncpg.connect(os.environ["SYNTHOS_PROFIT_REPORT_TEST_DSN"])
        self.addAsyncCleanup(self.db.close)
        self.assertEqual(await self.db.fetchval("select current_database()"), "synthos_profit_report_test")
        tx = self.db.transaction()
        await tx.start()
        async def rollback():
            await tx.rollback()
        self.addAsyncCleanup(rollback)
        self.web = uuid4()
        self.uid = await self.db.fetchval("""
            INSERT INTO users (email,password_hash,role) VALUES ('qa@example.test','fixture','test') RETURNING id
        """)
        await self.db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,state,decision_plan,funded_user_id,
               funded_at,funding_source,received_cny) VALUES ($1,'qa@example.test','registration',
               'completed','paygo',$2,now(),'trial',0)
        """, self.web, self.uid)
        await self.db.execute("INSERT INTO api_keys(user_id,key,name) VALUES($1,'fixture','fixture')", self.uid)

    async def test_active_subscription_and_expiry(self):
        self.assertTrue(await trial_for_key(self.db, "fixture"))
        group = await self.db.fetchval("INSERT INTO groups(name,subscription_type) VALUES('QA','subscription') RETURNING id")
        await self.db.execute("""
            INSERT INTO user_subscriptions(user_id,group_id,starts_at,expires_at)
            VALUES($1,$2,now()-interval '1 day',now()+interval '1 day')
        """, self.uid, group)
        self.assertFalse(await trial_for_key(self.db, "fixture"))
        await self.db.execute("UPDATE user_subscriptions SET expires_at=now() WHERE user_id=$1", self.uid)
        self.assertTrue(await trial_for_key(self.db, "fixture"))
        await self.db.execute("UPDATE users SET role='admin' WHERE id=$1", self.uid)
        self.assertFalse(await trial_for_key(self.db, "fixture"))

    async def test_equal_face_value_requires_confirmed_cash(self):
        await self.db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,plan,decision_plan,state,funded_user_id,funded_at)
            VALUES ($1,'qa@example.test','purchase','paygo','paygo','completed',$2,now())
        """, self.web, self.uid)
        self.assertTrue(await trial_for_key(self.db, "fixture"))
        await self.db.execute("""
            UPDATE synthos_requests SET funding_source='paid',received_cny=10 WHERE webui_id=$1 AND kind='purchase'
        """, self.web)
        self.assertFalse(await trial_for_key(self.db, "fixture"))

    async def test_native_order_requires_settlement(self):
        await self.db.execute("""
            INSERT INTO payment_orders(user_id,amount,pay_amount,expires_at,paid_at)
            VALUES ($1,1,1,now()+interval '1 day',now())
        """, self.uid)
        self.assertTrue(await trial_for_key(self.db, "fixture"))
        await self.db.execute("UPDATE payment_orders SET completed_at=now() WHERE user_id=$1", self.uid)
        self.assertFalse(await trial_for_key(self.db, "fixture"))
        await self.db.execute("UPDATE payment_orders SET refund_at=now(),refund_amount=amount WHERE user_id=$1", self.uid)
        self.assertTrue(await trial_for_key(self.db, "fixture"))
