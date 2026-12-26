"""Disposable Postgres integration tests. Supply a fresh synthos_profit_costs_test database."""
import os
import unittest
from datetime import date
from pathlib import Path

import asyncpg
from fastapi import HTTPException

from profit_costs import costs, save_costs


@unittest.skipUnless(os.environ.get("SYNTHOS_PROFIT_COST_TEST_DSN"), "disposable PostgreSQL required")
class CostIntegrationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.conn = await asyncpg.connect(os.environ["SYNTHOS_PROFIT_COST_TEST_DSN"])
        self.addAsyncCleanup(self.conn.close)
        self.assertEqual(await self.conn.fetchval("SELECT current_database()"), "synthos_profit_costs_test")
        self.tx = self.conn.transaction()
        await self.tx.start()
        self.addAsyncCleanup(self.rollback_transaction)
        await self.conn.execute("""
            CREATE ROLE synthos_control;
            CREATE TABLE accounts (
              id bigint PRIMARY KEY, name text, platform text, type text, status text DEFAULT 'active',
              schedulable boolean DEFAULT true, deleted_at timestamptz, credentials jsonb DEFAULT '{}'
            );
            INSERT INTO accounts (id,name,platform,type,credentials) VALUES
              (1,'alpha','openai','oauth','{"plan_type":" Plus ","access_token":"never copy this"}'),
              (2,'beta','openai','oauth','{"plan_type":"pro"}'),
              (3,'API Key','openai','apikey','{}'),
              (4,'free','openai','oauth','{"plan_type":"free"}');
        """)
        await self.conn.execute(Path(os.environ["SYNTHOS_PROFIT_COST_TEST_MIGRATION"]).read_text())
        self.month = await self.conn.fetchval(
            "SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Tokyo')::date")
        self.last_month = await self.conn.fetchval("SELECT ($1::date - interval '1 month')::date", self.month)

    async def rollback_transaction(self):
        await self.tx.rollback()

    async def test_settings_precedence_and_history(self):
        await self.conn.execute("""
            UPDATE synthos_profit_account_history SET started_at=$1::date::timestamp AT TIME ZONE 'Asia/Tokyo'
        """, self.month)
        initial = await costs(self.conn, self.month)
        self.assertEqual([a['id'] for a in initial['accounts']], [1, 2])
        self.assertEqual(initial['cost_cny'], 144)
        self.assertFalse(initial['complete'])
        self.assertEqual(initial['rates']['CNY'], 1)
        self.assertIsNone(initial['accounts'][1]['amount'])

        await self.conn.execute("SET LOCAL ROLE synthos_control")
        await save_costs(self.conn, self.last_month, dict(kind="type", plan="Pro", amount=100, currency="USD"))
        await save_costs(self.conn, self.month, dict(kind="account", id=1, amount=2000, currency="JPY"))
        await save_costs(self.conn, self.month, dict(kind="rate", currency="JPY", rate="0.05"))
        updated = await costs(self.conn, self.month)
        self.assertEqual(updated['complete'], updated['history_complete'])
        self.assertEqual(updated['cost_cny'], 820)
        self.assertEqual(updated['type_costs']['pro']['amount'], 100)
        self.assertEqual(updated['account_costs']['1']['amount'], 2000)
        prior = await costs(self.conn, self.last_month)
        self.assertEqual(prior['rates']['JPY'], 0.048)
        self.assertEqual(prior['accounts'], [])
        self.assertFalse(prior['complete'])
        for change in (dict(kind="type", plan="", amount=1, currency="JPY"),
                       dict(kind="rate", currency="CNY", rate=3),
                       dict(kind="rate", currency="USD", rate=0),
                       dict(kind="rate", currency="USD", rate="NaN"),
                       dict(kind="type", plan="pro", amount=-1, currency="CNY"),
                       dict(kind="account", id=7, amount=10, currency="CNY")):
            with self.assertRaises(HTTPException):
                await save_costs(self.conn, self.month, change)

    async def test_account_lifecycle_and_month_end(self):
        # Shift the bootstrap observation back one month in this disposable fixture.
        await self.conn.execute("""
            UPDATE synthos_profit_coverage SET started_at=$1::date::timestamp AT TIME ZONE 'Asia/Tokyo';
            """, self.last_month)
        await self.conn.execute("""
            UPDATE synthos_profit_account_history SET started_at=$1::date::timestamp AT TIME ZONE 'Asia/Tokyo';
            """, self.last_month)
        await self.conn.execute("""
            UPDATE accounts SET schedulable=false WHERE id=1;
            UPDATE accounts SET name='Gamma',credentials='{"plan_type":"plus"}' WHERE id=2;
            INSERT INTO accounts(id,name,platform,type,credentials)
            VALUES(5,'also plus','openai','oauth','{"plan_type":"plus"}');
        """)
        current = await costs(self.conn, self.month)
        prior = await costs(self.conn, self.last_month)
        self.assertTrue(current['complete'])
        self.assertEqual([(a['id'], a['active_at_cutoff']) for a in current['accounts']],
                         [(1, False), (2, True), (5, True)])
        self.assertEqual([(a['id'], a['name'], a['plan']) for a in prior['accounts']],
                         [(1, 'alpha', 'plus'), (2, 'beta', 'pro')])
        await self.conn.execute("""
            UPDATE accounts SET deleted_at=now() WHERE id=2;
            DELETE FROM accounts WHERE id=5;
            UPDATE accounts SET schedulable=true WHERE id=1;
        """)
        self.assertEqual([(a['id'], a['active_at_cutoff']) for a in (await costs(self.conn, self.month))['accounts']],
                         [(1, True), (2, False), (5, False)])
        self.assertEqual((await costs(self.conn, self.last_month))['accounts'], prior['accounts'])
        self.assertFalse(await self.conn.fetchval("""
            SELECT EXISTS(SELECT 1 FROM synthos_profit_account_history h WHERE to_jsonb(h)::text LIKE '%never copy%')
        """))

    async def test_month_counts_latest_overlapping_interval_once(self):
        await self.conn.execute("""
            UPDATE synthos_profit_coverage SET started_at='2025-01-01 00:00+09';
            INSERT INTO synthos_profit_account_history (account_id,started_at,ended_at,name,plan)
            VALUES (10,'2025-01-03 00:00+09','2025-01-05 00:00+09','ended mid-month','plus'),
                   (11,'2025-01-01 00:00+09','2025-01-07 00:00+09','old label','pro'),
                   (11,'2025-01-12 00:00+09','2025-02-01 00:00+09','latest January label','plus'),
                   (11,'2025-02-01 00:00+09',NULL,'February label','pro'),
                   (12,'2024-12-31 00:00+09','2025-01-01 00:00+09','already ended','plus'),
                   (13,'2025-01-12 00:00+09','2025-01-12 00:00+09','empty interval','plus');
        """)
        january = await costs(self.conn, date(2025, 1, 1))
        self.assertTrue(january['complete'])
        self.assertEqual(january['cost_cny'], 130.06)
        self.assertEqual([(a['id'], a['name'], a['plan'], a['active_at_cutoff']) for a in january['accounts']],
                         [(10, 'ended mid-month', 'plus', False), (11, 'latest January label', 'plus', True)])
        self.assertEqual([a['active_days'] for a in january['accounts']], [2.0, 26.0])

    async def test_settings_missing_fx_rounding_and_month_boundary(self):
        await self.conn.execute("""
            INSERT INTO accounts(id,name,platform,type,credentials) VALUES
              (5,'other provider','grok','oauth','{"subscription_tier":"supergrok"}'),
              (6,'unknown','openai','oauth','{}');
        """)
        await self.conn.execute("""
            UPDATE synthos_profit_account_history SET started_at=$1::date::timestamp AT TIME ZONE 'Asia/Tokyo'
        """, self.month)
        await save_costs(self.conn, self.month, dict(kind="type", plan="grok/supergrok", amount=10, currency="EUR"))
        await save_costs(self.conn, self.month, dict(kind="account", id=6, amount=0, currency="EUR"))
        report = await costs(self.conn, self.month)
        by_id = {a["id"]: a for a in report["accounts"]}
        self.assertIsNone(by_id[5]["cny"])
        self.assertIsNone(by_id[5]["full_month_cny"])
        self.assertEqual(by_id[6]["cny"], 0)
        await save_costs(self.conn, self.month, dict(kind="rate", currency="EUR", rate="7.1235"))
        updated = await costs(self.conn, self.month)
        self.assertEqual(updated["cost_cny"], 215.24)
        self.assertEqual(updated["rate_sources"]["EUR"], "configured")
        self.assertEqual(updated["rate_sources"]["JPY"], "default")
        await self.conn.execute("""
            UPDATE synthos_profit_coverage
            SET started_at=($1::date::timestamp AT TIME ZONE 'Asia/Tokyo') - interval '1 second';
        """, self.month)
        await self.conn.execute("""
            UPDATE synthos_profit_account_history
            SET started_at=($1::date::timestamp AT TIME ZONE 'Asia/Tokyo') - interval '1 second',
                ended_at=$1::date::timestamp AT TIME ZONE 'Asia/Tokyo'
            WHERE account_id=5
        """, self.month)
        previous = await costs(self.conn, self.last_month)
        self.assertFalse(previous['history_complete'])
        self.assertEqual([a['id'] for a in previous['accounts']], [5])
        current = await costs(self.conn, self.month)
        self.assertTrue(current['history_complete'])
        self.assertNotIn(5, [a['id'] for a in current['accounts']])
        next_month = await self.conn.fetchval("SELECT ($1::date + interval '1 month')::date", self.month)
        self.assertFalse((await costs(self.conn, next_month))['history_complete'])


@unittest.skipUnless(os.getenv("SYNTHOS_PROFIT_REPORT_TEST_DSN"), "requires a disposable migrated database")
class CostProrationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.conn = await asyncpg.connect(os.environ["SYNTHOS_PROFIT_REPORT_TEST_DSN"])
        self.addAsyncCleanup(self.conn.close)
        self.assertEqual(await self.conn.fetchval("SELECT current_database()"), "synthos_profit_report_test")
        tx = self.conn.transaction()
        await tx.start()

        async def rollback():
            await tx.rollback()

        self.addAsyncCleanup(rollback)

    async def test_partial_months_and_merged_overlapping_intervals(self):
        await self.conn.execute("""
            INSERT INTO synthos_profit_account_history (account_id,started_at,ended_at,name,plan)
            VALUES (90001,'2025-12-15 00:00+09',NULL,'partial','fixture'),
                   (90002,'2025-12-01 00:00+09','2026-01-01 00:00+09','whole','fixture'),
                   (90003,'2025-12-02 00:00+09','2025-12-12 00:00+09','earlier label','plus'),
                   (90003,'2025-12-08 00:00+09','2025-12-15 00:00+09','latest label','fixture'),
                   (90004,'2025-12-04 12:00+09','2025-12-05 00:00+09','zero','fixture'),
                   (90005,'2025-12-01 00:00+09','2025-12-16 12:00+09','rounding','fixture');
        """)
        december = date(2025, 12, 1)
        await save_costs(self.conn, december, dict(kind="type", plan="fixture", amount=100, currency="CNY"))
        await save_costs(self.conn, december, dict(kind="account", id=90004, amount=0, currency="EUR"))
        await save_costs(self.conn, december, dict(kind="account", id=90005, amount="0.01", currency="USD"))
        await save_costs(self.conn, december, dict(kind="rate", currency="USD", rate="2.5"))
        result = await costs(self.conn, december)
        self.assertEqual(result["cost_cny"], 196.79)
        self.assertEqual([(a["name"], a["plan"], a["active_at_cutoff"], a["active_days"], a["month_days"],
                           a["full_month_cny"], a["cny"]) for a in result["accounts"]], [
            ("partial", "fixture", True, 17.0, 31, 100.0, 54.84),
            ("whole", "fixture", True, 31.0, 31, 100.0, 100.0),
            ("latest label", "fixture", False, 13.0, 31, 100.0, 41.94),
            ("zero", "fixture", False, 0.5, 31, 0.0, 0.0),
            ("rounding", "fixture", False, 15.5, 31, 0.03, 0.01),
        ])

        await self.conn.execute("""
            UPDATE synthos_profit_account_history SET ended_at='2026-01-15 00:00+09' WHERE account_id=90001
        """)
        january = await costs(self.conn, date(2026, 1, 1))
        self.assertEqual(january["cost_cny"], 45.16)
        partial, = january["accounts"]
        self.assertEqual((partial["active_days"], partial["month_days"], partial["full_month_cny"], partial["cny"]),
                         (14.0, 31, 100.0, 45.16))
        self.assertFalse(partial["active_at_cutoff"])

    async def test_current_open_interval_is_projected_to_month_end(self):
        month = await self.conn.fetchval("SELECT date_trunc('month', statement_timestamp() AT TIME ZONE 'Asia/Tokyo')::date")
        await self.conn.execute("""
            INSERT INTO synthos_profit_account_history (account_id,started_at,name,plan)
            VALUES (90001,$1::date::timestamp AT TIME ZONE 'Asia/Tokyo','current','fixture')
        """, month)
        await save_costs(self.conn, month, dict(kind="type", plan="fixture", amount=100, currency="CNY"))
        account = next(a for a in (await costs(self.conn, month))["accounts"] if a["id"] == 90001)
        self.assertEqual(account["active_days"], account["month_days"])
        self.assertEqual(account["cny"], 100.0)
