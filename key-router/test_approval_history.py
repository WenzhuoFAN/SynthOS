"""Only administrators can search past decisions, including old, revoked and rejected requests."""
import os
from datetime import datetime
from unittest import IsolatedAsyncioTestCase, skipUnless
from unittest.mock import MagicMock
from uuid import uuid4

import asyncpg
import httpx
from fastapi import FastAPI

import onboarding as ob


DSN = os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN")
PATH = "/internal/synthos/admin/requests/history"
AUTH = {"x-synthos-service": "admin-fixture"}


class HistoryTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app = FastAPI()
        app.include_router(ob.router)
        app.state.synthos_admin = AUTH["x-synthos-service"]
        app.state.synthos_db = MagicMock()
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.pool = app.state.synthos_db

    async def test_history_requires_admin_and_valid_body(self):
        for headers in ({}, {"x-synthos-service": "web-fixture"}):
            self.assertEqual((await self.client.post(PATH, headers=headers, json={})).status_code, 403)
        for body in ({"page": 0}, {"page": True}, {"page": 2**63}, {"kind": "purchase"}, {"state": "pending"},
                     {"search": "x" * 255}, {"search": "\0"}, {"page_size": 500}):
            response = await self.client.post(PATH, headers=AUTH, json=body)
            self.assertIn(response.status_code, (400, 422), response.text)
        self.pool.acquire.assert_not_called()

    async def history(self, **body):
        response = await self.client.post(PATH, headers=AUTH, json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["data"]

    async def test_default_empty_history(self):
        self.pool.acquire.return_value.__aenter__.return_value.fetch.return_value = [{"total": 0, "id": None}]
        self.assertEqual(await self.history(), {"records": [], "page": 1, "page_size": 20, "total": 0})

    async def connect(self):
        self.db = await asyncpg.connect(DSN)
        self.addAsyncCleanup(self.db.close)
        self.assertEqual(await self.db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = self.db.transaction()
        await tx.start()

        async def rollback():
            await tx.rollback()

        self.addAsyncCleanup(rollback)
        self.pool.acquire.return_value.__aenter__.return_value = self.db
        self.email = f"{uuid4().hex}@example.invalid"

    @skipUnless(DSN, "requires a disposable migrated PostgreSQL database")
    async def test_filters_literal_search_and_decision_order(self):
        await self.connect()
        await self.db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,plan,state,decision_plan,updated_at,
                                         payment_note,display_name,payment_code,rejected_at,rejected_by)
            VALUES ($1,$2,'registration',NULL,'completed','paygo','2026-03-02Z',NULL,'注册用户',NULL,NULL,NULL),
                   ($1,$2,'purchase','mini','rejected',NULL,'2026-03-04Z','备注%_','申请人','FA37','2026-03-01Z',42),
                   ($1,$2,'purchase','plus','completed','paygo','2026-03-03Z','备注不同','老用户',NULL,NULL,NULL),
                   ($1,$2,'purchase','paygo','pending',NULL,now(),NULL,'待批',NULL,NULL,NULL)
        """, uuid4(), self.email)
        data = await self.history(search=f" {self.email.upper()} ")
        self.assertEqual(data["total"], 3)
        paygo, registration, rejected = data["records"]
        self.assertEqual((paygo["plan"], paygo["decision_plan"], paygo["decision_fx"]), ("plus", "paygo", None))
        self.assertEqual(registration["kind"], "registration")
        self.assertEqual(rejected["state"], "rejected")
        self.assertIsNone(rejected["decision_plan"])
        self.assertFalse(rejected["revocable"])
        self.assertEqual(datetime.fromisoformat(rejected["decided_at"]), datetime.fromisoformat("2026-03-01T00:00:00Z"))
        for kind, expected in (("registration", registration), ("paygo", paygo), ("subscription", rejected)):
            self.assertEqual((await self.history(kind=kind, search=self.email))["records"], [expected])
        for search in ("#fa37", "备注%_", "申请人", f"#{rejected['id']}"):
            self.assertIn(rejected, (await self.history(search=search, state="rejected"))["records"])
        self.assertEqual((await self.history(search=self.email, state="completed"))["records"], [paygo, registration])
        self.assertEqual((await self.history(search="备注%_"))["records"], [rejected])

    @skipUnless(DSN, "requires a disposable migrated PostgreSQL database")
    async def test_pages_include_older_decisions_and_only_safe_receipt_fields(self):
        await self.connect()
        rows = await self.db.fetch("""
            INSERT INTO synthos_requests(webui_id,email,kind,plan,state,decision_plan,decision_months,
                                         funding_source,received_cny,decision_fx,receipt,provision_nonce)
            SELECT $1,$2,'purchase','plus','completed','plus',1,'paid',79,
                   '{"rate":"7.12","token":"hidden"}','{"expires_at":"2027-03-01T00:00:00Z","api_key_id":99}',
                   repeat('a',64)
            FROM generate_series(1,23) RETURNING id
        """, uuid4(), self.email)
        ids = sorted((r["id"] for r in rows), reverse=True)
        await self.db.execute("""
            INSERT INTO synthos_cash_ledger(entry_key,version,kind,occurred_at,day_only,actor_id)
            VALUES ($1,1,'income','2026-03-01T00:00:00+09',true,42), ($1,2,'income','2026-03-02T00:00:00+09',true,42)
        """, f"request:{ids[-1]}:income")
        for page in (1, 2, 3):
            data = await self.history(page=page, search=self.email)
            self.assertEqual((data["total"], data["page_size"], data["page"]), (23, 20, page))
            self.assertEqual([r["id"] for r in data["records"]], ids[(page - 1) * 20:page * 20])
        record = (await self.history(page=2, search=self.email))["records"][-1]
        self.assertEqual(record["received_cny"], "79.00")
        self.assertTrue(record["received_day_only"])
        self.assertEqual(datetime.fromisoformat(record["received_at"]), datetime.fromisoformat("2026-03-02T00:00:00+09:00"))
        self.assertEqual(record["expires_at"], "2027-03-01T00:00:00Z")
        self.assertEqual(record["decision_fx"], {"rate": "7.12"})
        self.assertFalse({"receipt", "provision_nonce", "webui_id", "api_key_id"} & record.keys())

    @skipUnless(DSN, "requires a disposable migrated PostgreSQL database")
    async def test_only_latest_active_subscription_can_be_revoked(self):
        await self.connect()
        uid = await self.db.fetchval("INSERT INTO users(email,password_hash) VALUES($1,'fixture') RETURNING id",
                                     self.email)
        gid = await self.db.fetchval("""
            INSERT INTO groups(name,subscription_type) VALUES('History fixture','subscription') RETURNING id
        """)
        key = await self.db.fetchval("""
            INSERT INTO api_keys(user_id,group_id,key,name) VALUES($1,$2,'history-fixture','history') RETURNING id
        """, uid, gid)
        sub = await self.db.fetchval("""
            INSERT INTO user_subscriptions(user_id,group_id,starts_at,expires_at,status)
            VALUES ($1,$2,now(),now()+interval '1 day','active') RETURNING id
        """, uid, gid)
        await self.db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,plan,state,decision_plan,receipt)
            SELECT $1,$2,'purchase','plus','completed','plus',
                   jsonb_build_object('user_id',$3::bigint,'group_id',$4::bigint,'api_key_id',$5::bigint,
                                      'subscription_id',$6::bigint,'expires_at',now()+interval '1 day')
            FROM generate_series(1,2)
        """, uuid4(), self.email, uid, gid, key, sub)
        latest, older = (await self.history(search=self.email))["records"]
        self.assertTrue(latest["revocable"])
        self.assertFalse(older["revocable"])
        await self.db.execute("""
            INSERT INTO synthos_subscription_revocations
                (subscription_id, request_id, user_id, group_id, api_key_id, disabled_key_ids, actor_id, revoked_at)
            VALUES ($1,$2,$3,$4,$5,'{}',42,now())
        """, sub, latest["id"], uid, gid, key)
        revoked = (await self.history(search=self.email))["records"][0]
        self.assertFalse(revoked["revocable"])
        self.assertIsNotNone(revoked["revoked_at"])
