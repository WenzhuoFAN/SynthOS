"""Request rejections use the same account lock as approval, without funding or deleting the row."""
import os
from datetime import datetime
from unittest import IsolatedAsyncioTestCase, skipUnless
from unittest.mock import MagicMock, patch
from uuid import uuid4

import asyncpg
import httpx
from fastapi import FastAPI

import onboarding as ob


DSN = os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN")
BASE = "/internal/synthos"
ADMIN = BASE + "/admin/requests"
AUTH = {"x-synthos-service": "admin-fixture", "x-synthos-actor-id": "42"}
WEB = {"x-synthos-service": "web-fixture"}


def snapshot(row):
    return {key: row[key] for key in ("payment_code", "payment_note")}


@skipUnless(DSN, "requires a disposable migrated PostgreSQL database")
class RequestRejectionTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = await asyncpg.connect(DSN)
        self.addAsyncCleanup(self.db.close)
        self.assertEqual(await self.db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = self.db.transaction()
        await tx.start()

        async def rollback():
            await tx.rollback()

        self.addAsyncCleanup(rollback)

        # All requests use the same disposable transaction, even when a handler opens a savepoint.
        app = FastAPI()
        app.include_router(ob.router)
        app.state.synthos_admin = AUTH["x-synthos-service"]
        app.state.synthos_web = WEB["x-synthos-service"]
        pool = MagicMock()
        pool.acquire.return_value.__aenter__.return_value = self.db
        pool.fetchrow = self.db.fetchrow
        app.state.synthos_db = pool
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)
        self.identity = {"webui_id": str(uuid4()), "email": f"{uuid4().hex}@example.invalid"}

    async def submit(self, plan="paygo", **extras):
        return await self.client.post(BASE + "/events", headers=WEB, json={
            **self.identity, "kind": "purchase", "plan": plan, **extras,
        })

    async def purchase(self, plan="paygo", **extras):
        response = await self.submit(plan, **extras)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["data"]

    async def reject(self, row, status=200, *, body=None, headers=AUTH):
        response = await self.client.post(f"{ADMIN}/{row['id']}/reject", headers=headers,
                                          json=snapshot(row) if body is None else body)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    async def stored(self, row):
        return await self.db.fetchrow("SELECT * FROM synthos_requests WHERE id=$1", row["id"])

    async def pending(self):
        response = await self.client.get(ADMIN, headers=AUTH)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["data"]

    async def status_ids(self):
        response = await self.client.get(f"{BASE}/status/{self.identity['webui_id']}", headers=WEB)
        self.assertEqual(response.status_code, 200, response.text)
        return [row["id"] for row in response.json()["data"]["requests"]]

    async def test_rejection_is_audited_idempotent_and_not_a_payment(self):
        row = await self.purchase(payment_note="示例付款备注")
        before = await self.stored(row)
        reply = await self.reject(row)
        saved = await self.stored(row)
        self.assertEqual(reply["code"], 0)
        self.assertEqual(reply["data"]["id"], row["id"])
        self.assertEqual(reply["data"]["state"], "rejected")
        self.assertEqual(datetime.fromisoformat(reply["data"]["rejected_at"].replace("Z", "+00:00")),
                         saved["rejected_at"])
        self.assertEqual((saved["state"], saved["rejected_by"]), ("rejected", 42))
        for field in before.keys():
            if field not in ("state", "updated_at", "rejected_at", "rejected_by"):
                self.assertEqual(saved[field], before[field], field)
        self.assertEqual(await self.reject(row), reply)
        self.assertEqual(await self.stored(row), saved)
        self.assertFalse(await self.db.fetchval("""
            SELECT EXISTS(SELECT FROM synthos_profit_receipts WHERE id=$1)
                OR EXISTS(SELECT FROM synthos_memberships WHERE request_id=$1)
                OR EXISTS(SELECT FROM synthos_cash_ledger WHERE entry_key LIKE $2)
        """, row["id"], f"request:{row['id']}:%"))

    async def test_rejected_purchase_disappears_and_resubmission_gets_new_id_and_code(self):
        baseline = (await self.pending())["count"]
        row = await self.purchase()
        self.assertEqual((await self.pending())["count"], baseline + 1)
        self.assertEqual(await self.status_ids(), [row["id"]])
        await self.reject(row)
        data = await self.pending()
        self.assertEqual(data["count"], baseline)
        self.assertNotIn(row["id"], [r["id"] for r in data["requests"]])
        self.assertEqual(await self.status_ids(), [])
        # A stale note form must not recreate the old request or attach to the next one.
        stale = await self.submit(request_id=row["id"], payment_note="过期备注")
        self.assertEqual(stale.status_code, 409)
        replacement = await self.purchase()
        self.assertNotEqual(replacement["id"], row["id"])
        self.assertNotEqual(replacement["payment_code"], row["payment_code"])
        self.assertIsNone(replacement["payment_note"])
        self.assertEqual((await self.purchase())["id"], replacement["id"])
        await self.reject(row)
        self.assertEqual(await self.status_ids(), [replacement["id"]])
        self.assertEqual((await self.pending())["count"], baseline + 1)
        self.assertEqual((await self.stored(replacement))["state"], "pending")
        self.assertEqual((await self.submit("plus")).status_code, 409)
        await self.reject(replacement)
        self.assertEqual((await self.purchase("plus"))["plan"], "plus")

    async def test_rejected_order_does_not_look_like_an_earlier_success(self):
        older = await self.purchase("plus")
        await self.db.execute("UPDATE synthos_requests SET state='completed' WHERE id=$1", older["id"])
        self.assertEqual(await self.status_ids(), [older["id"]])
        newer = await self.purchase()
        await self.reject(newer)
        self.assertEqual(await self.status_ids(), [])
        self.assertEqual((await self.stored(older))["state"], "completed")
        fresh = await self.purchase()
        self.assertEqual(await self.status_ids(), [fresh["id"], older["id"]])

    async def test_cash_annotation_alone_prevents_rejection(self):
        for kind in ("income", "refund"):
            with self.subTest(kind=kind):
                self.identity["webui_id"] = str(uuid4())
                row = await self.purchase()
                before = await self.stored(row)
                await self.db.execute("""
                    INSERT INTO synthos_cash_ledger (entry_key, version, kind, occurred_at, actor_id)
                    VALUES ($1, 1, $2, now(), 42)
                """, f"request:{row['id']}:{kind}", kind)
                await self.reject(row, 409)
                self.assertEqual(await self.stored(row), before)

    async def test_out_of_range_stale_note_is_a_client_error(self):
        self.assertEqual((await self.submit(request_id=2**63, payment_note="旧备注")).status_code, 400)
        self.assertEqual(await self.status_ids(), [])

    async def test_stale_snapshots_conflict_and_null_note_is_explicit(self):
        row = await self.purchase()
        previous = await self.stored(row)
        for field in ("payment_code", "payment_note"):
            body = snapshot(row)
            del body[field]
            response = await self.client.post(f"{ADMIN}/{row['id']}/reject", headers=AUTH, json=body)
            self.assertIn(response.status_code, (400, 422), response.text)
        wrong = "ABCD" if row["payment_code"] != "ABCD" else "EFGH"
        for change in ({"payment_code": wrong}, {"payment_note": "不一致"}):
            await self.reject(row, 409, body=snapshot(row) | change)
        self.assertEqual(await self.stored(row), previous)
        newer = await self.purchase(request_id=row["id"], payment_note="新备注")
        await self.reject(row, 409)
        self.assertEqual((await self.stored(row))["state"], "pending")
        await self.reject(newer)

    async def test_admin_service_and_single_valid_actor_required(self):
        row = await self.purchase()
        old = await self.stored(row)
        for headers in ({}, WEB | {"x-synthos-actor-id": "42"}, {"x-synthos-service": "admin-fixture"},
                        AUTH | {"x-synthos-actor-id": "0"}, AUTH | {"x-synthos-actor-id": "-1"},
                        AUTH | {"x-synthos-actor-id": str(2**63)},
                        [*AUTH.items(), ("x-synthos-actor-id", "43")]):
            await self.reject(row, 403, headers=headers)
        self.assertEqual(await self.stored(row), old)
        await self.reject(row | {"id": 2**63 - 1}, 404)

    async def test_registration_locked_and_funded_rows_are_protected(self):
        response = await self.client.post(BASE + "/events", headers=WEB, json=self.identity)
        self.assertEqual(response.status_code, 200, response.text)
        registration = response.json()["data"]
        await self.reject(registration, 409)
        self.assertEqual((await self.stored(registration))["state"], "pending")
        for state in ("applying", "ready", "completed"):
            with self.subTest(state=state):
                row = await self.db.fetchrow("""
                    INSERT INTO synthos_requests(webui_id,email,kind,plan,state,decision_plan,decision_months,
                                                funding_source,received_cny)
                    VALUES ($1,$2,'purchase','plus',$3,'plus',2,'paid',158)
                    RETURNING *
                """, uuid4(), self.identity["email"], state)
                await self.reject(row, 409)
                self.assertEqual(await self.stored(row), row)
        # Pending alone is insufficient if provisioning or a decision has already started.
        for guard in ("decision_plan='plus'", "funded_at=now()", "funding_source='paid', received_cny=79",
                      "receipt='{}'::jsonb", "decision_credit=1.00", "provision_nonce=repeat('a',64)"):
            with self.subTest(guard=guard):
                row = await self.db.fetchrow("""
                    INSERT INTO synthos_requests(webui_id,email,kind,plan) VALUES ($1,$2,'purchase','plus')
                    RETURNING *
                """, uuid4(), self.identity["email"])
                row = await self.db.fetchrow(f"UPDATE synthos_requests SET {guard} WHERE id=$1 RETURNING *", row["id"])
                await self.reject(row, 409)
                self.assertEqual(await self.stored(row), row)

    async def test_rejection_blocks_approval_before_any_external_call(self):
        row = await self.purchase("plus")
        await self.reject(row)
        saved = await self.stored(row)
        with patch.object(ob.APIs, "call", side_effect=AssertionError("unexpected provisioning")) as call:
            for action in ("approve", "preview"):
                response = await self.client.post(
                    f"{ADMIN}/{row['id']}/{action}", headers=AUTH | {"authorization": "Bearer fixture"},
                    json={"plan": "plus", "subscription_months": 1, "received_cny": "79.00"})
                self.assertEqual(response.status_code, 409, response.text)
            call.assert_not_awaited()
        self.assertEqual(await self.stored(row), saved)

    async def test_approval_lock_conflicts_and_retry_after_release(self):
        row = await self.purchase()
        prior = await self.stored(row)
        other = await asyncpg.connect(DSN)
        self.addAsyncCleanup(other.close)
        await ob.take_lock(other, self.identity["email"])
        try:
            await self.reject(row, 409)
            self.assertEqual(await self.stored(row), prior)
        finally:
            await ob.release_lock(other, self.identity["email"])
        await self.reject(row)
        # No leaked session lock after success.
        await ob.take_lock(other, self.identity["email"])
        await ob.release_lock(other, self.identity["email"])
