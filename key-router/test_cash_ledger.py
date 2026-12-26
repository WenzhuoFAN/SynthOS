"""Cash journal invariants. Integration fixtures run only in the migrated disposable test DB."""
import os
from datetime import datetime, timedelta
from unittest import IsolatedAsyncioTestCase, TestCase, skipUnless
from unittest.mock import MagicMock
from uuid import uuid4

import asyncpg
import httpx
from fastapi import FastAPI, HTTPException
from pydantic import ValidationError

import cash_ledger as cash

PATH = "/internal/synthos/admin/requests/profit/ledger"
AUTH = {"x-synthos-service": "fixture", "x-synthos-actor-id": "42"}
AT = "2025-11-21T19:22:35Z"
DAY = "2025-11-22T00:00:00+09:00"
DSN = os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN")


def create(**changes):
    return dict(action="create", kind="income", title="历史实收", client_id=str(uuid4()),
                amount_cny="130.00", occurred_at=AT, day_only=True) | changes


class CashTest(TestCase):
    def test_day_precision_in_tokyo_and_future(self):
        at = datetime.fromisoformat(AT)
        self.assertEqual(cash.validate_time(at, True).isoformat(), DAY)
        self.assertEqual(cash.validate_time(at).isoformat(), "2025-11-22T04:22:35+09:00")
        for invalid in [datetime(2025, 1, 1), datetime.now(cash.TOKYO) + timedelta(days=2)]:
            with self.assertRaises(HTTPException):
                cash.validate_time(invalid)
        for changes in ({"actor_id": 7}, {"occurred_at": 12345}, {"kind": "refund"}, {"amount_cny": 3.5}):
            with self.assertRaises(ValidationError):
                cash.Create(**create(**changes))

    def test_unknown_dates_are_counted_but_missing_rates_are_explicit(self):
        rows = [dict(kind="income", amount_cny="130.00", occurred_at=None),
                dict(kind="income", amount_cny=None, occurred_at=AT),
                dict(kind="expense", amount_cny="12.11", occurred_at=AT),
                dict(kind="refund", amount_cny="4.25", occurred_at=AT)]
        self.assertEqual(cash.totals(rows), dict(received_cny="130.00", cost_cny="12.11", refunds_cny="4.25",
                                                 net_cny="113.64", missing_time=1, missing_fx=1, jpy_cost="0"))


class AuthTest(IsolatedAsyncioTestCase):
    async def test_no_browser_or_anonymous_access(self):
        app = FastAPI()
        app.include_router(cash.router)
        app.state.synthos_admin = "fixture"
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for headers in ({}, {"x-synthos-service": "fixture"}, AUTH | {"x-synthos-actor-id": "0"}):
                self.assertEqual((await client.get(PATH, headers=headers)).status_code, 403)
                self.assertEqual((await client.put(PATH, headers=headers, json=create())).status_code, 403)


@skipUnless(DSN, "requires a disposable migrated PostgreSQL database")
class JournalTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.db = await asyncpg.connect(DSN)
        self.addAsyncCleanup(self.db.close)
        self.assertEqual(await self.db.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = self.db.transaction(isolation="repeatable_read")
        await tx.start()

        async def rollback():
            await tx.rollback()

        self.addAsyncCleanup(rollback)
        app = FastAPI()
        app.include_router(cash.router)
        app.state.synthos_admin = "fixture"
        app.state.synthos_db = MagicMock()
        app.state.synthos_db.acquire.return_value.__aenter__.return_value = self.db
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=AUTH)
        self.addAsyncCleanup(self.client.aclose)

    async def put(self, data, status=200):
        response = await self.client.put(PATH, json=data)
        self.assertEqual(response.status_code, status, response.text)

    async def rows(self):
        response = await self.client.get(PATH)
        self.assertEqual(response.status_code, 200, response.text)
        return {r["key"]: r for r in response.json()["data"]["entries"]}

    async def test_versioned_add_redate_void_same_payload_retry_and_duplicate_detection(self):
        await self.db.execute("""
            INSERT INTO synthos_profit_account_history(account_id,started_at,name,plan)
            VALUES(92012,'2025-11-05','fixture upstream','plus')
        """)
        if await self.db.fetchval("SELECT EXISTS (SELECT FROM pg_roles WHERE rolname='synthos_control')"):
            await self.db.execute("SET LOCAL ROLE synthos_control")
            for permission in ("UPDATE", "DELETE", "TRUNCATE"):
                self.assertFalse(await self.db.fetchval("""
                    SELECT has_table_privilege(current_user,'public.synthos_cash_ledger',$1::text)
                """, permission))
            self.assertFalse(await self.db.fetchval("""
                SELECT has_column_privilege(current_user,'public.synthos_cash_ledger','recorded_at','INSERT')
            """))
        payment = create()
        expense = create(kind="expense", account_id=92012, title="支付 11 月账单", amount_cny="30.12")
        key = "manual:" + expense["client_id"]
        for data in (payment, expense, payment, expense):
            await self.put(data)
        await self.put(expense | {"amount_cny": "21.56"}, 409)
        await self.put(expense | {"client_id": str(uuid4())}, 409)
        rows = await self.rows()
        self.assertEqual((rows[key]["version"], rows[key]["occurred_at"], rows[key]["day_only"]), (1, DAY, True))
        self.assertEqual(rows[key]["account_id"], 92012)
        change = dict(action="date", key=key, version=1, occurred_at=AT)
        await self.put(change)
        await self.put(change)
        await self.put(change | {"occurred_at": DAY}, 409)
        await self.put(dict(action="void", key=key, version=1), 409)
        for _ in range(2):
            await self.put(dict(action="void", key=key, version=2))
        await self.put(expense)
        self.assertNotIn(key, await self.rows())
        records = await self.db.fetch("""
            SELECT version,actor_id,voided FROM synthos_cash_ledger WHERE entry_key=$1 ORDER BY version
        """, key)
        self.assertEqual([tuple(r) for r in records], [(1, 42, False), (2, 42, False), (3, 42, True)])
        self.assertIn("manual:" + payment["client_id"], await self.rows())

    async def test_jpy_expense_preserves_original_rate_after_edit_and_retry(self):
        data = create(kind="expense", title="日元上游月费", currency="JPY", amount="3000",
                      occurred_at="2025-11-30T15:00:00Z")
        await self.put(data, 400)  # Do not allow both currency inputs.
        del data["amount_cny"]
        for change in ({"kind": "income"}, {"amount": "300.5"}, {"amount": "0"}, {"amount": "-20"}):
            await self.put(data | change, 400)
        before = await cash.read_ledger(self.db)
        await self.db.execute("""
            DELETE FROM synthos_profit_cost_settings WHERE kind='rate' AND target='JPY'
        """)
        await self.put(data, 400)
        await self.db.execute("""
            INSERT INTO synthos_profit_cost_settings VALUES ('rate','JPY','0001-01-01','CNY',0.048),
                                                             ('rate','JPY','2025-12-01','CNY',0.047625)
        """)
        await self.put(data)
        key = "manual:" + data["client_id"]
        row = (await self.rows())[key]
        self.assertEqual((row["currency"], row["amount"], row["amount_cny"], row["rate"]),
                         ("JPY", "3000", "142.88", "0.047625"))
        await self.db.execute("""
            UPDATE synthos_profit_cost_settings SET amount=0.05 WHERE kind='rate' AND target='JPY'
        """)
        await self.put(data)
        await self.put(data | {"client_id": str(uuid4())}, 409)
        await self.put(dict(action="date", key=key, version=1, occurred_at=DAY, day_only=True))
        edited = (await self.rows())[key]
        self.assertEqual((edited["rate"], edited["amount_cny"]), ("0.047625", "142.88"))
        self.assertEqual(int((await cash.read_ledger(self.db))["jpy_cost"]), int(before["jpy_cost"]) + 3000)
        await self.put(dict(action="void", key=key, version=2))
        self.assertEqual((await cash.read_ledger(self.db))["jpy_cost"], before["jpy_cost"])

    async def test_invalid_edits_are_rejected(self):
        for change in ({"amount_cny": "0"}, {"amount_cny": "5.999"}, {"title": "   "},
                       {"account_id": 23}, {"occurred_at": "2025-11-01T09:45:00"}):
            await self.put(create(**change), 400)
        await self.put(dict(action="void", key="request:22:income", version=0), 400)
        await self.put(dict(action="date", key="order:22:income", version=0, occurred_at=AT), 400)
        await self.put(dict(action="date", key="manual:" + str(uuid4()), version=3, occurred_at=AT), 404)

    async def test_handled_requests_have_unconfirmed_dates_until_annotated(self):
        await self.db.execute("""
            INSERT INTO users(id,email,password_hash,role) VALUES (92201,'cash-excluded@example.invalid','fixture','test')
        """)
        async def purchase(source, amount, user=92202):
            return await self.db.fetchval("""
                INSERT INTO synthos_requests(webui_id,email,kind,state,plan,decision_plan,
                          funded_user_id,funding_source,received_cny,funded_at)
                VALUES ($1,'cash-example@example.invalid','purchase','completed','paygo','paygo',
                          $2,$3,$4,'2025-12-01') RETURNING id
            """, uuid4(), user, source, amount)
        before = await cash.read_ledger(self.db)
        uid = await purchase("paid", 110)
        await self.db.execute("""
            UPDATE synthos_requests SET refunded_cny=10, refunded_at='2025-12-18' WHERE id=$1
        """, uid)
        await purchase("trial", 0)
        await purchase("void", 0)
        await purchase(None, None)
        excluded = await purchase("paid", 199, 92201)
        cash_in, refund = f"request:{uid}:income", f"request:{uid}:refund"
        after = await cash.read_ledger(self.db)
        self.assertEqual(after["missing_time"], before["missing_time"] + 2)
        self.assertEqual(after["unresolved"], before["unresolved"] + 1)
        self.assertEqual(len(after["entries"]), len(before["entries"]) + 2)
        rows = await self.rows()
        self.assertIsNone(rows[cash_in]["occurred_at"])
        self.assertIsNone(rows[refund]["occurred_at"])
        change = dict(action="date", version=0, key=cash_in, occurred_at=AT)
        await self.put(change | {"key": f"request:{excluded}:income"}, 409)
        await self.put(change)
        await self.put(change)
        await self.put(change | {"occurred_at": DAY}, 409)
        await self.put(change | {"key": refund, "occurred_at": DAY}, 400)
        await self.put(change | {"key": refund, "occurred_at": DAY, "day_only": True})
        await cash.set_receipt_time(self.db, uid, "income", datetime.fromisoformat(DAY), 45, only_if_missing=True)
        self.assertEqual((await self.rows())[cash_in]["occurred_at"], "2025-11-22T04:22:35+09:00")
        self.assertEqual((await cash.read_ledger(self.db))["net_cny"], after["net_cny"])
        self.assertEqual(await self.db.fetchval("SELECT received_cny FROM synthos_requests WHERE id=$1", uid), 110)

    async def test_native_currencies_and_refund_month(self):
        await self.db.execute("""
            INSERT INTO synthos_profit_cost_settings VALUES ('rate','USD','2025-01-01','CNY',7),
                                                             ('rate','USD','2025-02-01','CNY',8);
            INSERT INTO users(id,email,password_hash,role) VALUES (92205,'native-example@example.invalid','fixture','user');
        """)
        async def order(currency):
            return await self.db.fetchval("""
                INSERT INTO payment_orders (user_id,order_type,amount,pay_amount,refund_amount,paid_at,refund_at,
                                            expires_at,status,out_trade_no,provider_snapshot)
                VALUES (92205,'subscription',100,80,25,'2025-01-31 14:59Z','2025-01-31 15:00Z','2025-02-01',
                        'PARTIALLY_REFUNDED',$1,jsonb_build_object('currency',$2::text)) RETURNING id
            """, str(uuid4()), currency)
        usd, unknown = await order("USD"), await order("XXX")
        rows = await self.rows()
        self.assertEqual(rows[f"order:{usd}:income"]["amount_cny"], "560.00")
        self.assertEqual(rows[f"order:{usd}:refund"]["amount_cny"], "160.00")
        self.assertIsNone(rows[f"order:{unknown}:income"]["amount_cny"])
        self.assertIsNone(rows[f"order:{unknown}:refund"]["amount_cny"])
