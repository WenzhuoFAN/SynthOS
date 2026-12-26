"""User-facing subscription data contains percentages, never monetary limits or balances."""

from decimal import Decimal
from math import isfinite


def number(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value):
        return value
    return None


def remaining_percent(window):
    limit = number(window.get("limit_usd"))
    used = number(window.get("used_usd"))
    if limit is None or limit <= 0 or used is None:
        return None
    # Use decimal arithmetic so boundaries like 0.45 out of 1 produce exactly 55%.
    limit, used = Decimal(str(limit)), Decimal(str(used))
    return max(Decimal(0), min(Decimal(100), (limit - used) * 100 / limit))


def percent_fields(percent):
    if percent is None:
        return {}
    return {"remaining_percent": int(percent), **({"under_one_percent": True} if 0 < percent < 1 else {})}


def subscription_percent_from_usage(usage):
    if not isinstance(usage, dict) or usage.get("status") != "active":
        return None
    windows = usage.get("windows")
    if not isinstance(windows, list):
        return None
    # Any enforced subscription window can stop the next request. A wallet's
    # rolling five-hour window is independent of these limits.
    percentages = (remaining_percent(w) for w in windows
                   if isinstance(w, dict) and w.get("period") in ("day", "week", "month"))
    return min((value for value in percentages if value is not None), default=None)


def public_membership(profile):
    windows = profile.get("windows") or []
    if profile.get("plan") == "paygo":
        return {**profile, "windows": [w for w in windows if isinstance(w, dict) and w.get("period") == "5h"]}
    public = {k: profile[k] for k in ("plan", "billing_plan", "plan_name", "status", "expires_at",
                                     "remaining_days", "daily_unlimited", "trial_only") if k in profile}
    public["has_wallet"] = (number(profile.get("balance_usd")) or 0) > 0
    public["windows"] = []
    for window in windows:
        if not isinstance(window, dict) or window.get("period") not in ("day", "week"):
            continue
        percent = remaining_percent(window)
        if percent is not None:
            public["windows"].append({"period": window["period"], "resets_at": window.get("resets_at"),
                                      **percent_fields(percent)})
    return public
