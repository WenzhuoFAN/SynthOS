import asyncio
import json
import os
import unittest
from datetime import date
from decimal import Decimal as D
from uuid import uuid4

import asyncpg
import httpx

from fastapi import FastAPI, HTTPException
import onboarding as ob
from pricing import Rate, issue_quote, settlement, trial_settlement
from profit import monthly_bounds, receipts, subscription_totals


class FundingTests(unittest.TestCase):
    def setUp(self):
        self.rate = Rate(D("7.20"), "fallback")
        self.quote = issue_quote(self.rate, "test")["token"]

    def test_ultra_annual_term_and_pro_isolation(self):
        annual = ob.Decision(plan="ultra", received_cny="1419")
        self.assertEqual(ob.PLANS["ultra"], ("Ultra", 360))
        self.assertEqual(ob.PLANS["pro"], ("Pro", 30))
        self.assertEqual(ob.subscription_term({"state": "pending"}, annual), (12, 360))
        for months in (1, 11, 13):
            with self.assertRaises(HTTPException):
                ob.subscription_term({"state": "pending"}, annual.model_copy(update={"subscription_months": months}))
        self.assertEqual(ob.subscription_term({"state": "pending"}, ob.Decision(plan="pro")), (1, 30))
        self.assertEqual(ob.subscription_term({"state": "applying", "decision_months": 12}, annual), (12, 360))
        self.assertEqual(ob.approval_funding({"funding_source": None}, annual, None), ("paid", D(1419)))

    def test_subscription_receipt_is_structured_for_admin_only(self):
        record = {"decision_credit": None, "decision_fx": None, "webui_id": uuid4(),
                  "created_at": date(2026, 12, 15), "receipt": '{"expires_at":"2027-12-10"}'}
        self.assertEqual(ob.safe_row(record, admin=True)["receipt"]["expires_at"], "2027-12-10")
        self.assertNotIn("receipt", ob.safe_row(record))

    def test_ultra_group_contract(self):
        group = dict(name="Ultra", daily_limit_usd=None, weekly_limit_usd=40, monthly_limit_usd=130,
                     platform="openai", is_exclusive=True, subscription_type="subscription", rate_multiplier=1, rpm_limit=4)
        ob.check_subscription_group("ultra", group)
        for change in (dict(daily_limit_usd=8), dict(weekly_limit_usd=41), dict(monthly_limit_usd=129),
                       dict(name="Pro"), dict(rpm_limit=0), dict(rate_multiplier=1.4)):
            with self.assertRaises(HTTPException):
                ob.check_subscription_group("ultra", group | change)

    def test_new_paygo_uses_fixed_markup(self):
        decision = ob.Decision(plan="paygo", received_cny="100", quote_token=self.quote)
        credit, fx = settlement(decision, "test")
        self.assertEqual((credit, fx["markup"], fx["received_cny"]), (D("9.92"), "1.4000", "100.00"))
        with self.assertRaises(HTTPException):
            settlement(decision.model_copy(update={"markup": "1.30"}), "test")

    def test_registration_trial_records_zero_cash_and_face_value(self):
        credit, fx = trial_settlement(self.rate)
        self.assertEqual((credit, fx["face_cny"], fx["received_cny"], fx["markup"]),
                         (D("0.99"), "10.00", "0.00", "1.4000"))

    def test_locked_paygo_retry_preserves_old_markup(self):
        fx = {"received_cny": "10.00", "markup": "1.30"}
        row = {"state": "applying", "decision_credit": D("1.07"), "decision_fx": json.dumps(fx)}
        decision = ob.Decision(plan="paygo", received_cny="10.00", markup="1.30")
        self.assertEqual(ob.payment_for(row, decision, "test"), (D("1.07"), fx))
        self.assertEqual(ob.approval_funding(row | {"funding_source": None}, decision, fx), (None, None))

    def test_subscription_cash_required_and_retry_locked(self):
        decision = ob.Decision(plan="mini")
        row = {"state": "pending", "funding_source": None, "received_cny": None}
        with self.assertRaises(HTTPException):
            ob.approval_funding(row, decision, None)
        cash = decision.model_copy(update={"received_cny": "49.80"})
        self.assertEqual(ob.payment_for(row, cash, "test"), (None, None))
        self.assertEqual(ob.approval_funding(row, cash, None), ("paid", D("49.80")))
        locked = {"state": "ready", "funding_source": "paid", "received_cny": D("49.80")}
        self.assertEqual(ob.approval_funding(locked, decision, None), ("paid", D("49.80")))
        with self.assertRaises(HTTPException):
            ob.approval_funding(locked, cash.model_copy(update={"received_cny": "49.81"}), None)

    def test_reconciliation_of_historical_ten_depends_on_explicit_source(self):
        row = {"decision_plan": "paygo", "decision_fx": '{"received_cny":"10.00"}', "decision_credit": D("0.99")}
        self.assertEqual(ob.reconciled_cash(row, "trial", "10"), D("0"))
        self.assertEqual(ob.reconciled_cash(row, "paid", "10"), D("10"))
        for plan, amount in [("mini", "10"), ("paygo", "9.99")]:
            with self.assertRaises(HTTPException):
                ob.reconciled_cash(row | {"decision_plan": plan}, "trial", amount)


@unittest.skipUnless(os.getenv("SYNTHOS_TEST_DATABASE_URL"), "requires a disposable migrated PostgreSQL database")
class NoncePersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_first_nonce_survives_concurrent_workers_and_token_rotation(self):
        pool = await asyncpg.create_pool(os.environ["SYNTHOS_TEST_DATABASE_URL"], min_size=1, max_size=3)
        request_id = None
        try:
            request_id = await pool.fetchval("""
                INSERT INTO public.synthos_requests (webui_id,email,kind)
                VALUES ($1,'nonce-fixture@test.invalid','registration') RETURNING id
            """, uuid4())
            first, second = await asyncio.gather(ob.redemption_nonce(pool, request_id, "worker-token-a"),
                                                  ob.redemption_nonce(pool, request_id, "worker-token-b"))
            self.assertEqual(first, second)
            rotated = await ob.redemption_nonce(pool, request_id, "later-token")
            self.assertEqual(rotated, first)
            self.assertNotIn("provision_nonce", ob.REQUEST_FIELDS)
            self.assertNotIn("provision_nonce", ob.APPROVAL_FIELDS)
        finally:
            if request_id:
                await pool.execute("DELETE FROM public.synthos_requests WHERE id=$1", request_id)
            await pool.close()


@unittest.skipUnless(os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN"), "requires a disposable migrated database")
class ReceiptReconciliationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = await asyncpg.create_pool(os.environ["SYNTHOS_PROFIT_REPORT_TEST_DSN"], min_size=1, max_size=2)
        self.addAsyncCleanup(self.db.close)
        self.assertEqual(await self.db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        app = FastAPI()
        app.include_router(ob.router)
        app.state.synthos_admin = "fixture"
        app.state.synthos_db = self.db
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
        self.addAsyncCleanup(self.client.aclose)

    async def purchase(self, plan="paygo"):
        request_id = await self.db.fetchval("""
            INSERT INTO public.synthos_requests (webui_id,email,kind,state,plan,decision_plan,decision_credit)
            VALUES ($1,'receipt-fixture@test.invalid','purchase','completed',$2,$2,0.99) RETURNING id
        """, uuid4(), plan)
        self.addAsyncCleanup(self.db.execute, "DELETE FROM public.synthos_requests WHERE id=$1", request_id)
        return request_id

    async def put(self, request_id, source, *, actor=42, **amounts):
        return await self.client.put(f"/internal/synthos/admin/requests/profit/receipts/{request_id}",
                                     headers={"x-synthos-service": "fixture", "x-synthos-actor-id": str(actor)},
                                     json={"source": source, **amounts})

    async def stored(self, request_id):
        return await self.db.fetchrow("""
            SELECT funding_source, received_cny, reconciled_at, reconciled_by,
                   refunded_cny, refunded_at, refunded_by, decision_months, service_months
            FROM public.synthos_requests WHERE id=$1
        """, request_id)

    def assert_receipt(self, response, request_id, source, cash, refund=None, *, service_months=None):
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), {"code": 0, "data": {
            "id": request_id, "source": source, "received_cny": cash, "refunded_cny": refund,
            "service_months": service_months,
        }})

    def assert_error(self, response, status, message):
        self.assertEqual(response.status_code, status, response.text)
        self.assertEqual(response.json(), {"code": status, "message": message})

    async def test_actual_cash_dates_are_independent_of_service_month_and_atomic(self):
        uid = await self.purchase("plus")
        self.addAsyncCleanup(self.db.execute,
            "DELETE FROM public.synthos_cash_ledger WHERE entry_key LIKE $1", f"request:{uid}:%")
        paid = await self.put(uid, "paid", received_cny="130", service_months=2,
                              received_at="2026-11-22T00:00:00+09:00", day_only=True)
        self.assert_receipt(paid, uid, "paid", "130.00", service_months=2)
        stamp = await self.db.fetchrow("""
            SELECT occurred_at AT TIME ZONE 'Asia/Tokyo' AS local_time,day_only,actor_id
            FROM synthos_cash_ledger WHERE entry_key=$1
        """, f"request:{uid}:income")
        self.assertEqual((stamp["local_time"].date(), stamp["day_only"], stamp["actor_id"]),
                         (date(2026,11,22), True, 42))
        pending = await self.client.get("/internal/synthos/admin/requests", headers={"x-synthos-service": "fixture"})
        self.assertEqual(pending.status_code, 200)
        self.assertIn('recent_subscriptions', pending.json()['data'])
        async with self.db.acquire() as db:
            november = await receipts(db,*monthly_bounds(date(2026,11,1)), {"CNY":D(1)})
        row = next(r for r in november["paid_receipts"] if r["id"] == uid)
        self.assertEqual((row["received_cny"],row["received_day_only"]), (130,True))
        denied = await self.put(uid, "paid", refunded_cny="10", refund_at="2026-11-21T23:59:00+09:00")
        self.assertEqual(denied.status_code, 400)
        self.assertIsNone((await self.stored(uid))["refunded_cny"])
        refund = await self.put(uid, "paid", refunded_cny="10", refund_at="2026-12-05T18:11:07+09:00")
        self.assert_receipt(refund,uid,"paid","130.00","10.00",service_months=2)
        self.assertTrue(await self.db.fetchval("SELECT occurred_at IS NOT NULL FROM synthos_cash_current WHERE entry_key=$1", f"request:{uid}:refund"))
        await self.put(uid, "paid", refunded_cny="")
        self.assertIsNone(await self.db.fetchval("SELECT occurred_at FROM synthos_cash_current WHERE entry_key=$1", f"request:{uid}:refund"))

    async def test_void_then_paid_and_locked_repeats(self):
        request_id = await self.purchase("mini")
        self.assert_receipt(await self.put(request_id, "void"), request_id, "void", "0.00")
        voided = await self.stored(request_id)
        self.assertEqual((voided["funding_source"], voided["received_cny"], voided["reconciled_by"]),
                         ("void", D("0"), 42))
        for cash in ("", "0", "0.00"):
            self.assert_receipt(await self.put(request_id, "void", actor=43, received_cny=cash),
                                request_id, "void", "0.00")
        self.assertEqual(await self.stored(request_id), voided)

        self.assert_receipt(await self.put(request_id, "paid", actor=43, received_cny="49.80", service_months=2),
                            request_id, "paid", "49.80", service_months=2)
        paid = await self.stored(request_id)
        self.assertEqual(paid["reconciled_by"], 43)
        self.assertGreater(paid["reconciled_at"], voided["reconciled_at"])
        self.assert_receipt(await self.put(request_id, "paid", received_cny="49.8"),
                            request_id, "paid", "49.80", service_months=2)
        for response in (await self.put(request_id, "void"),
                         await self.put(request_id, "paid", received_cny="49.81")):
            self.assert_error(response, 409, "此笔入账已核对，请刷新记录")
        self.assertEqual(await self.stored(request_id), paid)

    async def test_service_months_control_accrual_and_can_be_changed_on_paid_receipt(self):
        request_id = await self.purchase("plus")
        await self.db.execute("""
            UPDATE public.synthos_requests SET decision_months=1,funded_at='2025-11-30 12:00+09' WHERE id=$1
        """, request_id)
        november = monthly_bounds(date(2025, 11, 1))
        december = monthly_bounds(date(2025, 12, 1))
        rates = {"CNY": D(1)}

        cash = await receipts(self.db, *november, rates)
        self.assertEqual([(row["id"], row["months"]) for row in cash["unresolved"]], [(request_id, 1)])
        self.assert_receipt(await self.put(request_id, "paid", received_cny="130", service_months=2),
                            request_id, "paid", "130.00", service_months=2)
        cash = await receipts(self.db, *november, rates)
        self.assertEqual([(row["id"], row["months"]) for row in cash["paid_receipts"]], [(request_id, 2)])
        self.assertEqual(cash["paid_plans_cny"], D(130))
        self.assertEqual(await subscription_totals(self.db, *november), (D(65), D(65)))
        self.assertEqual(await subscription_totals(self.db, *december), (D(65), D(0)))

        initial = await self.stored(request_id)
        self.assert_receipt(await self.put(request_id, "paid", actor=43, service_months=4),
                            request_id, "paid", "130.00", service_months=4)
        self.assert_receipt(await self.put(request_id, "paid", received_cny="130.00", service_months=4),
                            request_id, "paid", "130.00", service_months=4)
        self.assert_error(await self.put(request_id, "paid", received_cny="131", service_months=3),
                          409, "此笔入账已核对，请刷新记录")
        self.assertEqual(dict(await self.stored(request_id)), dict(initial) | {"service_months": 4})
        self.assertEqual(initial["decision_months"], 1)
        self.assertEqual(await subscription_totals(self.db, *november), (D("32.50"), D("97.50")))

    async def test_service_months_require_a_paid_subscription(self):
        paygo = await self.purchase()
        plus = await self.purchase("plus")
        undecided = await self.purchase("plus")
        await self.db.execute("UPDATE public.synthos_requests SET decision_plan=NULL WHERE id=$1", undecided)
        for request_id, source, amounts in (
            (paygo, "paid", {"received_cny": "10"}),
            (undecided, "paid", {"received_cny": "130"}),
            (plus, "trial", {"received_cny": "10"}),
            (plus, "void", {}),
        ):
            with self.subTest(source=source):
                before = await self.stored(request_id)
                self.assert_error(await self.put(request_id, source, service_months=2, **amounts),
                                  400, "仅订阅类真实收款可设置服务月数")
                self.assertEqual(await self.stored(request_id), before)

    async def test_service_months_range(self):
        request_id = await self.purchase("plus")
        before = await self.stored(request_id)
        for months in (0, 1217):
            with self.subTest(months=months):
                self.assert_error(await self.put(request_id, "paid", received_cny="130", service_months=months),
                                  400, "服务月数须为 1 到 1216")
                self.assertEqual(await self.stored(request_id), before)
        self.assert_receipt(await self.put(request_id, "paid", received_cny="130", service_months=1216),
                            request_id, "paid", "130.00", service_months=1216)
        self.assert_receipt(await self.put(request_id, "paid", service_months=1),
                            request_id, "paid", "130.00", service_months=1)

    async def test_void_then_trial(self):
        request_id = await self.purchase()
        self.assert_receipt(await self.put(request_id, "void"), request_id, "void", "0.00")
        self.assert_receipt(await self.put(request_id, "trial", actor=43, received_cny="10"),
                            request_id, "trial", "0.00")
        trial = await self.stored(request_id)
        self.assertEqual((trial["funding_source"], trial["received_cny"], trial["reconciled_by"]),
                         ("trial", D("0"), 43))
        self.assert_receipt(await self.put(request_id, "trial", received_cny="10.00"),
                            request_id, "trial", "0.00")
        self.assertEqual(await self.stored(request_id), trial)

    async def test_void_rejects_nonzero_cash(self):
        request_id = await self.purchase()
        self.assert_error(await self.put(request_id, "void", received_cny="0.01"),
                          400, "作废入账的实收金额必须为 0")
        self.assertIsNone((await self.stored(request_id))["funding_source"])

    async def test_paid_refund_set_change_clear_and_repeat(self):
        request_id = await self.purchase()
        self.assert_receipt(await self.put(request_id, "paid", received_cny="10", refunded_cny="2.50"),
                            request_id, "paid", "10.00", "2.50")
        initial = await self.stored(request_id)
        self.assertEqual((initial["refunded_cny"], initial["refunded_by"]), (D("2.50"), 42))
        self.assertIsNotNone(initial["refunded_at"])
        for refund in (None, "2.5"):
            self.assert_receipt(await self.put(request_id, "paid", actor=43, refunded_cny=refund),
                                request_id, "paid", "10.00", "2.50")
        self.assertEqual(await self.stored(request_id), initial)

        for previous, clear in ((initial["refunded_at"], ""), (None, "0")):
            self.assert_receipt(await self.put(request_id, "paid", actor=43, refunded_cny="10"),
                                request_id, "paid", "10.00", "10.00")
            changed = await self.stored(request_id)
            self.assertEqual((changed["refunded_cny"], changed["refunded_by"]), (D("10"), 43))
            if previous is None:
                self.assertGreater(changed["refunded_at"], initial["refunded_at"])
            else:
                self.assertEqual(changed["refunded_at"], previous)
            self.assertEqual(changed["reconciled_at"], initial["reconciled_at"])
            self.assertEqual(changed["reconciled_by"], initial["reconciled_by"])
            for _ in range(2):
                self.assert_receipt(await self.put(request_id, "paid", refunded_cny=clear),
                                    request_id, "paid", "10.00")
                cleared = await self.stored(request_id)
                self.assertEqual((cleared["refunded_cny"], cleared["refunded_at"], cleared["refunded_by"]),
                                 (None, None, None))

    async def test_invalid_refunds_leave_receipt_unchanged(self):
        request_id = await self.purchase()
        self.assert_error(await self.put(request_id, "paid", received_cny="10", refunded_cny="10.01"),
                          400, "退款金额不能超过实收金额")
        self.assertIsNone((await self.stored(request_id))["funding_source"])
        for source in ("void", "trial"):
            cash = "10" if source == "trial" else "0"
            self.assert_receipt(await self.put(request_id, source, received_cny=cash),
                                request_id, source, "0.00")
            before = await self.stored(request_id)
            self.assert_error(await self.put(request_id, source, received_cny=cash, refunded_cny="1"),
                              400, "仅真实收款可登记退款")
            self.assertEqual(await self.stored(request_id), before)

    async def test_invalid_refund_preserves_existing_paid_receipt(self):
        request_id = await self.purchase()
        self.assert_receipt(await self.put(request_id, "paid", received_cny="10000000000", refunded_cny="1"),
                            request_id, "paid", "10000000000.00", "1.00")
        initial = await self.stored(request_id)
        for refund, message in (
            ("10000000000.01", "退款金额不能超过实收金额"),
            ("10000000000", "退款金额超出可登记范围"),
            ("1.001", "请填写实际收到的 CNY 金额（最多两位小数）"),
        ):
            with self.subTest(refund=refund):
                self.assert_error(await self.put(request_id, "paid", refunded_cny=refund), 400, message)
        self.assertEqual(await self.stored(request_id), initial)


if __name__ == "__main__":
    unittest.main()
