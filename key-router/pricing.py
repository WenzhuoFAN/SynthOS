"""Server-owned CNY pricing quotes for SynthOS pay-as-you-go approvals."""

from asyncio import Lock
from base64 import urlsafe_b64decode, urlsafe_b64encode
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from hmac import compare_digest, digest
import json
import re
from time import monotonic, time
from xml.etree import ElementTree

import httpx
from fastapi import HTTPException


BOC_URL = "https://www.boc.cn/sourcedb/whpj/"
ECB_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
CENT = Decimal("0.01")
RATE_PRECISION = Decimal("0.000001")
FALLBACK_RATE = Decimal("7.20")
PAYGO_MARKUP = Decimal("1.4000")
TRIAL_FACE_CNY = Decimal("10.00")


@dataclass(frozen=True)
class Rate:
    value: Decimal
    source: str
    published_at: datetime | None = None

    def fields(self):
        return {"rate": f"{self.value:.6f}", "source": self.source,
                "published_at": self.published_at.isoformat() if self.published_at else None}


def validated_rate(value):
    rounded = Decimal(value).quantize(RATE_PRECISION, rounding=ROUND_HALF_UP)
    if not Decimal("2") <= rounded <= Decimal("20"):
        raise ValueError("Unexpected CNY per USD quote")
    return rounded


def boc_rate(body):
    candidates = []
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr\s*>", body, re.I | re.S):
        cells = [cell.strip() for cell in re.findall(r"<td\b[^>]*>(.*?)</td\s*>", row, re.I | re.S)]
        if len(cells) < 8 or cells[0] != "美元":
            continue
        date = cells[6].split(maxsplit=1)[0].replace("/", "-")
        published = datetime.fromisoformat(date + "T" + cells[7])
        published = published.replace(tzinfo=timezone(timedelta(hours=8)))
        candidates.append(Rate(validated_rate(Decimal(cells[3]) / 100), "boc", published))
    return max(candidates, key=lambda quote: quote.published_at)


def ecb_rate(body):
    root = ElementTree.fromstring(body)
    for node in root.iter():
        if "time" not in node.attrib:
            continue
        rates = {item.get("currency"): item.get("rate") for item in node}
        published = datetime.fromisoformat(node.attrib["time"]).replace(tzinfo=timezone.utc)
        return Rate(validated_rate(Decimal(rates["CNY"]) / Decimal(rates["USD"])), "ecb", published)
    raise ValueError("No ECB reference date")


class RateCache:
    def __init__(self):
        self.lock = Lock()
        self.current = None
        self.last_boc = None
        self.refresh_at = 0

    async def get(self, client):
        async with self.lock:
            if self.current and monotonic() < self.refresh_at:
                return self.current
            now = datetime.now(timezone.utc)
            primary = await self.fetch(client, BOC_URL, boc_rate, now, timedelta(days=4))
            if primary:
                self.last_boc = primary
            elif self.last_boc and now - self.last_boc.published_at <= timedelta(days=4):
                primary = replace(self.last_boc, source="boc_cached")
            quote = primary or await self.fetch(client, ECB_URL, ecb_rate, now, timedelta(days=7))
            self.current = quote or Rate(FALLBACK_RATE, "fallback")
            self.refresh_at = monotonic() + (300 if primary and primary.source == "boc" else 60)
            return self.current

    @staticmethod
    async def fetch(client, url, parser, now, max_age):
        try:
            response = await client.get(url, timeout=5, headers={"Cache-Control": "no-cache"})
            response.raise_for_status()
            quote = parser(response.text)
            if timedelta(minutes=-5) <= now - quote.published_at <= max_age:
                return quote
        except (httpx.HTTPError, ValueError, InvalidOperation, KeyError, IndexError, TypeError, ElementTree.ParseError):
            pass
        return None


def decimal_input(raw, precision, maximum, label):
    if raw is None or len(raw) > 24 or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", raw.strip()):
        raise HTTPException(400, label)
    value = Decimal(raw)
    if value <= 0 or value >= maximum or value != value.quantize(precision):
        raise HTTPException(400, label)
    return value


def markup_value(raw):
    return decimal_input(raw, Decimal("0.0001"), Decimal("1000000"), "请填写有效的定价溢价倍率（最多四位小数）")


def cash_amount(raw):
    return decimal_input(raw, CENT, Decimal("1000000000000"), "请填写实际收到的 CNY 金额（最多两位小数）")


def cash_and_markup(decision):
    return (
        cash_amount(decision.received_cny),
        markup_value(decision.markup),
    )


def issue_quote(rate, secret):
    fields = rate.fields() | {"valid_until": int(time()) + 600}
    payload = urlsafe_b64encode(json.dumps(fields, separators=(",", ":")).encode()).decode()
    signature = digest(secret.encode(), ("paygo-quote:" + payload).encode(), "sha256").hex()
    return fields | {"token": payload + "." + signature}


def read_quote(token, secret):
    if token and len(token) < 1024 and "." in token:
        payload, signature = token.split(".", 1)
        expected = digest(secret.encode(), ("paygo-quote:" + payload).encode(), "sha256").hex()
        if compare_digest(expected.encode(), signature.encode()):
            fields = json.loads(urlsafe_b64decode(payload))
            if fields["valid_until"] >= time():
                return {key: fields[key] for key in ("rate", "source", "published_at")}
    raise HTTPException(409, "汇率报价已失效，请刷新汇率并核对入账额度")


def settlement(decision, secret):
    if decision.markup is not None and markup_value(decision.markup) != PAYGO_MARKUP:
        raise HTTPException(400, "按量充值的定价倍率固定为 1.4")
    return converted_credit(cash_amount(decision.received_cny), read_quote(decision.quote_token, secret))


def trial_settlement(rate):
    credit, fx = converted_credit(TRIAL_FACE_CNY, rate.fields())
    return credit, fx | {"face_cny": f"{TRIAL_FACE_CNY:.2f}", "received_cny": "0.00"}


def converted_credit(cash, quote):
    markup = PAYGO_MARKUP
    credit = (cash / (Decimal(quote["rate"]) * markup)).quantize(CENT, rounding=ROUND_HALF_UP)
    if credit == 0:
        raise HTTPException(400, "折算后不足 USD 0.01，请合并实收金额后审批")
    if credit >= 10**12:
        raise HTTPException(400, "折算后超出可入账范围")
    return credit, quote | {"received_cny": f"{cash:.2f}", "markup": f"{markup:.4f}", "credit_usd": f"{credit:.2f}"}
