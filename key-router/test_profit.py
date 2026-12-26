import os
import unittest
from uuid import uuid4
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import asyncpg
from fastapi import HTTPException
from onboarding import APIs
from datetime import date
from decimal import Decimal as D

from profit import (Allocation, amortize, monthly_bounds, native_order_cash, prepaid_balances,
                    profit_totals, receipts, report, subscription_totals, usage)


class ProfitTest(unittest.TestCase):
    def test_trial_first_cross_month_and_no_retroactive_funding(self):
        wallet = Allocation()
        self.assertEqual(wallet.consume(D(2))['unknown_usd'], 2)
        wallet.credit('paid', 'p', D(4), D(40))
        wallet.credit('trial', 't', D(2), D(10))
        self.assertEqual(wallet.consume(D('1.5'))['trial_cny'], D('7.5'))
        following = wallet.consume(D('2.5'))
        self.assertEqual(following['trial_cny'], D('2.5'))
        self.assertEqual(following['paid_cny'], D(20))
        self.assertEqual(following['unknown_usd'], 0)

    def test_unverified_grant_and_reversal(self):
        wallet = Allocation()
        wallet.credit(None, 'unknown', D(1), None)
        wallet.credit('paid', 'order', D(2), D(40))
        wallet.withdraw('order', D('1.5'))
        usage = wallet.consume(D(2))
        self.assertEqual(usage['unknown_usd'], D('1.5'))
        self.assertEqual(usage['paid_cny'], 10)

    def test_refund_of_spent_lot_draws_from_shared_balance(self):
        wallet = Allocation()
        wallet.credit('paid', 'first', D(10), D(10))
        wallet.consume(D(10))
        wallet.credit('paid', 'second', D(10), D(20))
        wallet.withdraw('first', D(10))
        self.assertEqual(wallet.consume(D(3))['unknown_usd'], 3)

    def test_profit_totals_use_known_cost_subtotal(self):
        self.assertEqual(profit_totals(D(40), D(0)), (D(40), None))
        self.assertEqual(profit_totals(D(40), D(20)), (D(20), D(200)))

    def test_tokyo_calendar_month(self):
        start, end = monthly_bounds(date(2026, 12, 1))
        self.assertEqual(start.isoformat(), '2026-12-01T00:00:00+09:00')
        self.assertEqual(end.isoformat(), '2027-01-01T00:00:00+09:00')


class AmortizationTest(unittest.TestCase):
    def schedule(self, received, months, refund, refund_month, expected):
        approved = date(2026, 1, 1)
        recognized = [amortize(D(received), months, approved, D(refund), refund_month, date(2026, month, 1))
                      for month in range(1, len(expected) + 1)]
        self.assertEqual(recognized, [D(value) for value in expected])
        self.assertEqual(sum(recognized), D(received) - D(refund))
        self.assertEqual(amortize(D(received), months, approved, D(refund), refund_month, date(2025, 12, 1)), 0)

    def test_one_month_and_ultra(self):
        self.schedule("39.80", 1, "0", None, ["39.80", "0"])
        self.schedule("1419", 12, "0", None, ["118.25"] * 12)
        # Historical receipts must keep their original cash amount.
        self.schedule("1089", 12, "0", None, ["90.75"] * 12)

    def test_final_month_absorbs_rounding(self):
        self.schedule("100", 3, "0", None, ["33.33", "33.33", "33.34"])
        self.schedule("100", 6, "0", None, ["16.67"] * 5 + ["16.65"])
        self.schedule("0.06", 10, "0", None, ["0.01"] * 6 + ["0"] * 4)

    def test_mid_window_refund_reprices_remaining_months(self):
        self.schedule("120", 4, "20", date(2026, 2, 1), ["30", "23.33", "23.33", "23.34", "0"])

    def test_refund_after_window(self):
        self.schedule("100", 2, "12", date(2026, 4, 1), ["50", "50", "0", "-12", "0"])

    def test_full_refund_and_refund_exceeding_unearned_amount(self):
        self.schedule("100", 4, "100", date(2026, 1, 1), ["0", "0", "0", "0"])
        self.schedule("100", 4, "100", date(2026, 3, 1), ["25", "25", "-50", "0"])


class PortalProvisioningTest(unittest.IsolatedAsyncioTestCase):
    async def test_existing_test_user_uses_regular_customer_provisioning(self):
        api = APIs(None, "Bearer fixture")
        for role, status in (("user", "active"), ("test", "active"), ("admin", "active"), ("test", "disabled")):
            account = {"id": 1, "email": "customer@example.invalid", "role": role, "status": status}
            api.all_items = AsyncMock(return_value=[account])
            if role in ("test", "user") and status == "active":
                self.assertEqual(await api.existing_user(account), account)
            else:
                with self.assertRaises(HTTPException) as denied:
                    await api.existing_user(account)
                self.assertEqual(denied.exception.status_code, 409)


class EstimateTest(unittest.IsolatedAsyncioTestCase):
    async def test_report_totals_and_estimate_reasons(self):
        db = MagicMock()
        db.fetchval = AsyncMock(return_value=0)
        pool = MagicMock()
        pool.acquire.return_value.__aenter__.return_value = db
        request = SimpleNamespace(headers={"x-synthos-service": "fixture"},
                                  app=SimpleNamespace(state=SimpleNamespace(synthos_admin="fixture", synthos_db=pool)))
        fixed = {"cost_cny": 20, "complete": True, "history_complete": True,
                 "history_from": "2025-01-01T00:00:00+09:00",
                 "accounts": [{"amount": 20, "cny": 20}], "rates": {"CNY": 1}}
        finance = {"revenue_cny": D(40), "unconverted_currencies": []}
        for cost_changes, cash_currencies, usage_currencies, balance_currencies, currencies, reasons in (
            ({}, [], set(), set(), [], []),
            ({"complete": False, "accounts": fixed["accounts"] + [{"amount": None, "cny": None}]},
             [], set(), set(), [], ["部分账号月费未设置"]),
            ({"complete": False, "accounts": fixed["accounts"] + [{"amount": 10, "cny": None}]},
             [], set(), set(), [], ["存在未设置汇率的币种"]),
            ({}, ["EUR"], {"GBP", "EUR"}, {"CAD", "GBP"}, ["CAD", "EUR", "GBP"], ["存在未设置汇率的币种"]),
            ({}, [], {"EUR"}, set(), ["EUR"], ["存在未设置汇率的币种"]),
            ({}, [], set(), {"CAD"}, ["CAD"], ["存在未设置汇率的币种"]),
            ({"history_complete": False, "history_from": "2025-01-02T00:00:00+09:00"},
             [], set(), set(), [], ["成本追踪起点晚于月初"]),
        ):
            with self.subTest(cost_changes=cost_changes, currencies=currencies):
                with (patch("profit.costs", return_value=fixed | cost_changes),
                      patch("profit.receipts", return_value=finance | {"unconverted_currencies": cash_currencies}),
                      patch("profit.usage", return_value={"paid_usage_cny": D(30),
                                                         "unconverted_currencies": usage_currencies}),
                      patch("profit.native_order_cash", return_value=(D(5), D(15), D(0), set(cash_currencies))),
                      patch("profit.subscription_totals", return_value=(D(20), D(80))),
                      patch("profit.prepaid_balances", return_value=(D(70), D(5), balance_currencies))):
                    result = (await report(request, month="2025-01"))["data"]
                self.assertEqual((result["net_cny"], result["break_even_pct"]), (D(20), D(200)))
                self.assertEqual((result["accrual_net_cny"], result["accrual_break_even_pct"]), (D(45), D(325)))
                self.assertEqual(result["finance"]["accrual"], {
                    "subscriptions_cny": D(20), "orders_cny": D(15), "paygo_usage_cny": D(30), "revenue_cny": D(65),
                })
                self.assertEqual((result["finance"]["deferred_subscription_cny"],
                                  result["finance"]["prepaid_liability_cny"],
                                  result["finance"]["unattributed_balance_usd"]), (D(80), D(70), D(5)))
                self.assertEqual((result["estimated"], result["estimate_reasons"]), (bool(reasons), reasons))
                self.assertEqual(result["finance"]["unconverted_currencies"], currencies)


@unittest.skipUnless(os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN"), "requires a disposable migrated database")
class MonthlyReportTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = db = await asyncpg.connect(os.environ["SYNTHOS_PROFIT_REPORT_TEST_DSN"])
        self.addAsyncCleanup(db.close)
        self.assertEqual(await db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = db.transaction()
        await tx.start()
        async def rollback():
            await tx.rollback()
        self.addAsyncCleanup(rollback)

    async def test_cash_is_counted_once_and_trial_crosses_month_boundary(self):
        db = self.db
        identity = uuid4()
        await db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,plan,state,decision_plan,
                    funding_source,received_cny,funded_at,funded_user_id,funded_credit_usd)
            VALUES ($1,'fixture@test.invalid','registration',NULL,'completed','paygo',
                    'trial',0,'2026-11-29 12:00+09',123,2),
                   ($1,'fixture@test.invalid','purchase','paygo','completed','paygo',
                    'paid',40,'2026-12-01 00:00+09',123,4),
                   ($1,'fixture@test.invalid','purchase','plus','completed','plus',
                    'paid',80,'2026-12-01 12:00+09',123,NULL),
                   ($1,'fixture@test.invalid','purchase','paygo','completed','paygo',
                    NULL,NULL,'2026-12-02 00:00+09',123,1)
        """, identity)
        await db.execute("""
            INSERT INTO synthos_wallet_spend VALUES
            (1,123,'2026-11-30 23:59:59+09',1,1),
            (2,123,'2026-12-01 00:00:00+09',3,3),
            (3,123,'2027-01-01 00:00:00+09',2,2)
        """)
        start, end = monthly_bounds(date(2026, 12, 1))
        rates = {"CNY": D(1), "USD": D(7)}
        cash = await receipts(db, start, end, rates)
        detail = await usage(db, start, end, rates)
        self.assertEqual((cash["paid_paygo_cny"], cash["paid_plans_cny"], cash["revenue_cny"]), (40, 80, 120))
        unresolved, = cash["unresolved"]
        self.assertIsNone(unresolved["months"])
        self.assertEqual((detail["trial_used_cny"], detail["paid_usage_cny"]), (5, 20))
        self.assertEqual((detail["paygo_base_cny"], detail["paygo_billed_cny"], detail["markup_cny"]),
                         (21, D("29.4"), D("8.4")))

    async def test_role_filters_all_finance_and_restore_preserves_original_records(self):
        db = self.db
        test_uid = 82001
        portal, old_portal, member_portal, unrelated = (uuid4() for _ in range(4))
        await db.execute("""
            INSERT INTO users(id,email,username,password_hash,role) VALUES
              (82001,'old@example.invalid','Tester','fixture','user'),(82002,'buyer@example.invalid','Buyer','fixture','user')
        """)
        await db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,state,receipt) VALUES
              ($1,'renamed@example.invalid','registration','completed','{"user_id":82001}');
        """, old_portal)
        # A mutable email is never sufficient evidence of ownership. Explicit funded user IDs win.
        await db.execute("""
            INSERT INTO synthos_requests(webui_id,email,kind,plan,state,decision_plan,receipt,
                                        funding_source,received_cny,funded_user_id,funded_credit_usd,funded_at)
            VALUES
              ($1,'old@example.invalid','purchase','paygo','completed','paygo','{"user_id":"82002"}','paid',30,82001,3,'2026-12-01 01:00Z'),
              ($1,'old@example.invalid','purchase','plus','completed','plus','{"user_id":"82001"}','paid',7,NULL,NULL,'2026-12-01 01:00Z'),
              ($2,'before-rename@example.invalid','purchase','paygo','completed','paygo',NULL,NULL,NULL,NULL,1,'2026-12-01 01:00Z'),
              ($3,'previous@example.invalid','purchase','paygo','completed','paygo','{"user_id":"9999999999999999999"}','paid',12,NULL,1,'2026-12-01 01:00Z'),
              ($1,'old@example.invalid','purchase','paygo','completed','paygo','{"user_id":"82001"}','paid',4,82002,1,'2026-12-01 01:00Z'),
              ($4,'old@example.invalid','purchase','mini','completed','mini',NULL,'paid',6,NULL,NULL,'2026-12-01 01:00Z')
        """, portal, old_portal, member_portal, unrelated)
        await db.execute("""
            INSERT INTO synthos_memberships(webui_id,email,user_id,request_id,plan)
            SELECT $1,'renamed-member@example.invalid',82001,id,'paygo' FROM synthos_requests WHERE webui_id=$1 LIMIT 1
        """, member_portal)
        await db.execute("""
            INSERT INTO payment_orders (user_id,order_type,amount,pay_amount,refund_amount,paid_at,refund_at,
                                        completed_at,expires_at,status,out_trade_no)
            VALUES (82001,'balance',10,10,4,'2026-12-01 01:00Z','2026-12-02 01:00Z','2026-12-01 01:00Z',
                    '2026-12-20','PARTIALLY_REFUNDED','role-refund'),
                   (82002,'subscription',20,20,0,'2026-12-01 01:00Z',NULL,'2026-12-01 01:00Z',
                    '2026-12-20','COMPLETED','role-plan')
        """)
        await db.execute("""
            INSERT INTO synthos_wallet_spend VALUES
                (82001,82001,'2026-12-03 00:00Z',17,18),(82002,82002,'2026-12-03 00:00Z',2,2)
        """)
        start, end = monthly_bounds(date(2026, 12, 1))
        rates = {"CNY": D(1), "USD": D(7)}

        async def snapshot():
            return await receipts(db, start, end, rates), await usage(db, start, end, rates)

        original = await snapshot()
        self.assertEqual(original[0]["revenue_cny"], 85)
        self.assertEqual(len(original[0]["unresolved"]), 1)
        self.assertEqual(original[1]["paygo_base_usd"], 20)
        await db.execute("UPDATE users SET role='test',deleted_at=now() WHERE id=$1", test_uid)
        filtered, detail = await snapshot()
        self.assertEqual(filtered["revenue_cny"], 30)
        self.assertEqual(filtered["unresolved"], [])
        self.assertEqual((detail["paygo_base_usd"], detail["paid_usage_cny"], detail["unattributed_usage_usd"]), (2, 4, 1))
        excluded = await db.fetchrow("SELECT id,email,username,deleted_at FROM synthos_profit_excluded_users WHERE id=$1", test_uid)
        self.assertEqual(excluded["username"], "Tester")
        self.assertIsNotNone(excluded["deleted_at"])
        await db.execute("UPDATE users SET role='user' WHERE id=$1", test_uid)
        self.assertEqual(await snapshot(), original)

    async def test_manual_refunds_follow_tokyo_cash_month_and_void_is_ignored(self):
        await self.db.execute("""
            INSERT INTO users(id,email,password_hash,role) VALUES (83001,'refund-test@example.invalid','fixture','test')
        """)
        await self.db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,state,plan,decision_plan,decision_months,
                funding_source,received_cny,funded_at,funded_user_id,refunded_cny,refunded_at)
            VALUES ($1,'refunds@example.invalid','purchase','completed','paygo','paygo',NULL,
                    'paid',40,'2026-12-01 00:00+09',NULL,7,'2026-12-31 15:00Z'),
                   ($1,'refunds@example.invalid','purchase','completed','plus','plus',3,
                    'paid',90,'2026-12-20 00:00+09',NULL,10,'2027-01-12 00:00+09'),
                   ($1,'refunds@example.invalid','purchase','completed','paygo','paygo',NULL,
                    'void',0,'2026-12-21 00:00+09',NULL,NULL,NULL),
                   ($1,'refunds@example.invalid','purchase','completed','paygo','paygo',NULL,
                    'paid',50,'2026-12-22 00:00+09',83001,30,'2027-01-02 00:00+09')
        """, uuid4())
        rates = {"CNY": D(1)}
        december = await receipts(self.db, *monthly_bounds(date(2026, 12, 1)), rates)
        january = await receipts(self.db, *monthly_bounds(date(2027, 1, 1)), rates)
        self.assertEqual((december["revenue_cny"], december["refunds_cny"], december["unresolved"]), (130, 0, []))
        self.assertEqual([row["plan"] for row in december["voided_receipts"]], ["paygo"])
        self.assertEqual((january["revenue_cny"], january["refunds_cny"], january["paid_receipts"]), (-17, 17, []))
        self.assertEqual((january["paid_paygo_cny"], january["paid_plans_cny"]), (-7, -10))
        paygo, plan = december["paid_receipts"]
        self.assertEqual(set(paygo), {"id", "plan", "received_cny", "approved_at", "months", "refunded_cny", "refunded_at"})
        self.assertEqual((paygo["plan"], paygo["received_cny"], paygo["months"], paygo["refunded_cny"]),
                         ("paygo", 40, None, 7))
        self.assertEqual((plan["plan"], plan["received_cny"], plan["months"], plan["refunded_cny"]),
                         ("plus", 90, 3, 10))
        self.assertEqual(paygo["approved_at"], monthly_bounds(date(2026, 12, 1))[0])
        self.assertEqual(paygo["refunded_at"], monthly_bounds(date(2027, 1, 1))[0])

    async def test_subscription_accrual_and_deferred_balances(self):
        db = self.db
        identity = uuid4()
        await db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,state,plan,decision_plan,decision_months,
                    funding_source,received_cny,funded_at)
            VALUES ($1,'subscription@example.invalid','purchase','completed','ultra','ultra',NULL,
                    'paid',1089,'2024-12-31 15:00Z')
        """, identity)
        january = monthly_bounds(date(2025, 1, 1))
        february = monthly_bounds(date(2025, 2, 1))
        self.assertEqual(await subscription_totals(db, *january), (D("90.75"), D("998.25")))
        self.assertEqual(await subscription_totals(db, *february), (D("90.75"), D("907.50")))
        self.assertEqual(await subscription_totals(db, *monthly_bounds(date(2025, 12, 1))), (D("90.75"), D(0)))
        self.assertEqual(await subscription_totals(db, *monthly_bounds(date(2026, 1, 1))), (D(0), D(0)))

        await db.execute("""
            INSERT INTO users(id,email,password_hash,role) VALUES (84001,'excluded@example.invalid','fixture','test')
        """)
        await db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,state,plan,decision_plan,decision_months,
                    funding_source,received_cny,funded_at,funded_user_id,refunded_cny,refunded_at)
            VALUES ($1,'subscription@example.invalid','purchase','completed','mini','mini',NULL,
                    'paid',50,'2025-01-05 00:00+09',NULL,NULL,NULL),
                   ($1,'subscription@example.invalid','purchase','completed','plus','plus',4,
                    'paid',120,'2025-01-07 00:00+09',NULL,20,'2025-02-04 00:00+09'),
                   ($1,'subscription@example.invalid','purchase','completed','mini','mini',1,
                    'paid',10,'2025-01-10 00:00+09',NULL,5,'2025-06-01 00:00+09'),
                   ($1,'excluded@example.invalid','purchase','completed','ultra','ultra',12,
                    'paid',999,'2025-01-07 00:00+09',84001,NULL,NULL)
        """, identity)
        self.assertEqual(await subscription_totals(db, *january), (D("180.75"), D("1088.25")))
        self.assertEqual(await subscription_totals(db, *february), (D("114.08"), D("954.17")))
        self.assertEqual(await subscription_totals(db, *monthly_bounds(date(2025, 6, 1))), (D("85.75"), D("544.50")))

    async def test_paid_wallet_liability_uses_all_funded_users_and_respects_cutoff(self):
        db = self.db
        await db.execute("""
            INSERT INTO users(id,email,password_hash,role) VALUES (85001,'excluded@example.invalid','fixture','test')
        """)
        await db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,state,plan,decision_plan,
                    funding_source,received_cny,funded_at,funded_user_id,funded_credit_usd)
            VALUES ($1,'wallet@example.invalid','purchase','completed','paygo','paygo',
                    'paid',100,'2025-01-05 00:00+09',85002,10),
                   ($1,'wallet@example.invalid','purchase','completed','paygo','paygo',
                    'trial',0,'2025-01-06 00:00+09',85002,2),
                   ($1,'wallet@example.invalid','purchase','completed','paygo','paygo',
                    'trial',0,'2025-01-06 00:00+09',85003,3),
                   ($1,'wallet@example.invalid','purchase','completed','paygo','paygo',
                    'void',0,'2025-01-07 00:00+09',85003,4),
                   ($1,'excluded@example.invalid','purchase','completed','paygo','paygo',
                    'paid',900,'2025-01-07 00:00+09',85001,90),
                   ($1,'wallet@example.invalid','purchase','completed','paygo','paygo',
                    'paid',50,'2025-02-01 00:00+09',85004,5)
        """, uuid4())
        await db.execute("""
            INSERT INTO synthos_wallet_spend VALUES
                (85001,85002,'2025-01-20 00:00+09',5,5),
                (85002,85001,'2025-01-20 00:00+09',1,1),
                (85003,85002,'2025-02-01 00:00+09',1,1)
        """)
        rates = {"CNY": D(1), "USD": D(7)}
        start, end = monthly_bounds(date(2025, 1, 1))
        self.assertEqual((await usage(db, start, end, rates))["paid_usage_cny"], 30)
        self.assertEqual(await prepaid_balances(db, end, rates), (D(70), D(7), set()))
        _, february_end = monthly_bounds(date(2025, 2, 1))
        self.assertEqual(await prepaid_balances(db, february_end, rates), (D(110), D(7), set()))

    async def test_wallet_missing_rates_follow_monthly_usage_and_remaining_balances(self):
        db = self.db
        await db.execute("""
            INSERT INTO users(id,email,password_hash) VALUES (87001,'wallet-fx@example.invalid','fixture');
            INSERT INTO payment_orders (user_id,order_type,amount,pay_amount,paid_at,completed_at,
                                        expires_at,status,out_trade_no,provider_snapshot)
            VALUES (87001,'balance',2,20,'2024-12-05','2024-12-05','2024-12-06',
                    'COMPLETED','wallet-chf','{"currency":"CHF"}'),
                   (87001,'balance',3,30,'2024-12-06','2024-12-06','2024-12-07',
                    'COMPLETED','wallet-eur','{"currency":"EUR"}'),
                   (87001,'balance',4,40,'2024-12-07','2024-12-07','2024-12-08',
                    'COMPLETED','wallet-cad','{"currency":"CAD"}');
            INSERT INTO synthos_wallet_spend VALUES
                (87001,87001,'2024-12-20',2,2),(87002,87001,'2025-01-15',3,3);
        """)
        start, end = monthly_bounds(date(2025, 1, 1))
        rates = {"CNY": D(1), "USD": D(7)}
        detail = await usage(db, start, end, rates)
        self.assertEqual((detail["unattributed_usage_usd"], detail["unconverted_currencies"]), (D(3), {"EUR"}))
        self.assertEqual(await prepaid_balances(db, end, rates), (D(0), D(4), {"CAD"}))
        self.assertEqual((await receipts(db, start, end, rates))["unconverted_currencies"], [])

    async def test_native_subscription_orders_recognize_cash_and_later_refunds(self):
        db = self.db
        await db.execute("""
            INSERT INTO users(id,email,password_hash,role) VALUES
                (86001,'buyer@example.invalid','fixture','user'),
                (86002,'excluded@example.invalid','fixture','test');
            INSERT INTO payment_orders (user_id,order_type,amount,pay_amount,refund_amount,paid_at,refund_at,
                                        completed_at,expires_at,status,out_trade_no,provider_snapshot)
            VALUES (86001,'subscription',100,80,25,'2025-01-05 00:00+09','2025-02-04 00:00+09','2025-01-05 00:00+09',
                    '2025-01-06','PARTIALLY_REFUNDED','native-plan','{"currency":"USD"}'),
                   (86001,'balance',100,70,0,'2025-01-05 00:00+09',NULL,'2025-01-05 00:00+09',
                    '2025-01-06','COMPLETED','native-wallet','{"currency":"CNY"}'),
                   (86001,'subscription',100,60,50,'2025-01-05 00:00+09','2025-02-04 00:00+09','2025-01-05 00:00+09',
                    '2025-01-06','PARTIALLY_REFUNDED','native-missing-rate','{"currency":"EUR"}'),
                   (86002,'subscription',100,50,0,'2025-01-05 00:00+09',NULL,'2025-01-05 00:00+09',
                    '2025-01-06','COMPLETED','native-excluded','{"currency":"CNY"}')
        """)
        rates = {"CNY": D(1), "USD": D(7)}
        january = monthly_bounds(date(2025, 1, 1))
        february = monthly_bounds(date(2025, 2, 1))
        self.assertEqual(await native_order_cash(db, *january, rates), (D(70), D(560), D(0), {"EUR"}))
        february_orders = await native_order_cash(db, *february, rates)
        self.assertEqual(february_orders, (D(0), D(-140), D(140), {"EUR"}))
        await db.execute("""
            INSERT INTO synthos_requests (webui_id,email,kind,state,plan,decision_plan,
                    funding_source,received_cny,funded_at,refunded_cny,refunded_at)
            VALUES ($1,'manual@example.invalid','purchase','completed','paygo','paygo',
                    'paid',10,'2025-01-05 00:00+09',5,'2025-02-04 00:00+09')
        """, uuid4())
        cash = await receipts(db, *february, rates, orders=february_orders)
        self.assertEqual((cash["revenue_cny"], cash["refunds_cny"]), (D(-145), D(145)))
