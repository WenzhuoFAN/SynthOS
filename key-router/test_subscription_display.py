"""The web profile and desktop status must both keep subscription amounts private."""

import json
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx

import onboarding


class WebProfileTest(unittest.IsolatedAsyncioTestCase):
    async def profile(self, plan, *, active=True):
        row = dict(plan=plan, group_id=1, balance_usd=123.456, expires_at=None)
        usage = {
            "status": "active",
            "windows": [
                {"period": "day", "limit_usd": 1, "used_usd": 0.45, "resets_at": "2030-01-01T00:00:00Z"},
                {"period": "week", "limit_usd": 5, "used_usd": 4.99999, "remaining_usd": 0.00001},
                {"period": "month", "limit_usd": 100, "used_usd": 10},
                {"period": "5h", "used_usd": 2.5, "limit_usd": None},
            ],
        }
        keys = SimpleNamespace(primary="fixture" if active else None,
                               subscription=None if plan == "paygo" else "fixture", paygo="wallet")
        state = SimpleNamespace(
            synthos_db=SimpleNamespace(fetchrow=AsyncMock(return_value=row)),
            keys=SimpleNamespace(pool=None, lookup_route=AsyncMock(return_value=keys)),
            synthos_web="test", synthos_admin="test", upstream="http://example.test",
            http=SimpleNamespace(get=AsyncMock(return_value=httpx.Response(
                200, json=usage, request=httpx.Request("GET", "http://example.test/usage")))),
        )
        request = SimpleNamespace(headers={"x-synthos-service": "test"}, app=SimpleNamespace(state=state))
        with patch.object(onboarding, "trial_for_key", AsyncMock(return_value=False)):
            return (await onboarding.membership(uuid4(), "fixture@example.test", request))["data"]

    async def test_subscription_remaining_percent_only(self):
        for plan in ("mini", "plus", "pro", "ultra", "subscription"):
            with self.subTest(plan=plan):
                profile = await self.profile(plan)
                self.assertNotIn("usd", json.dumps(profile).lower())
                self.assertNotIn("123.456", json.dumps(profile))
                self.assertTrue(profile["has_wallet"])
                self.assertEqual(profile["windows"], [
                    {"period": "day", "remaining_percent": 55, "resets_at": "2030-01-01T00:00:00Z"},
                    {"period": "week", "remaining_percent": 0, "under_one_percent": True, "resets_at": None},
                ])
                inactive = await self.profile(plan, active=False)
                self.assertNotIn("usd", json.dumps(inactive).lower())
                self.assertEqual(inactive["windows"], [])

    async def test_paygo_keeps_its_wallet_but_only_receives_its_own_window(self):
        profile = await self.profile("paygo")
        self.assertEqual(profile["balance_usd"], 123.456)
        self.assertEqual(profile["windows"], [{"period": "5h", "limit_usd": None, "used_usd": 2.5}])
