"""Isolate the SynthOS Claude subscription benefit from ordinary model traffic."""
from asyncio import CancelledError, sleep
from collections import deque
from dataclasses import dataclass
from datetime import datetime
import json
import logging
from math import isfinite
from os import environ
from tempfile import SpooledTemporaryFile
from time import monotonic
import re
from uuid import uuid4
from zoneinfo import ZoneInfo

import ijson
from anyio import CancelScope, to_thread
from fastapi import HTTPException
from redis.asyncio import Redis
from redis.exceptions import RedisError

from trial_access import MAX_BODY_BYTES

KEY_PREFIX = "synthos:claude:v1:"
TOKYO = ZoneInfo("Asia/Tokyo")
FIVE_HOURS_MS = 5 * 60 * 60 * 1000
# The private Sub2API endpoint uses a shorter hard deadline than the Redis lease.
REQUEST_SECONDS = 300
LEASE_MS = 330_000
CIRCUIT_STATUS = {401, 403, 429}
CIRCUIT_STATUS_VALUES = {str(code) for code in CIRCUIT_STATUS}
MIN_OUTPUT_TOKENS = 128  # Matches Sub2API's Anthropic compatibility floor.
UPSTREAM_STATUS = "x-synthos-claude-upstream-status"
FALLBACK_HEADER = "x-synthos-claude-fallback"
EFFECTIVE_MODEL_HEADER = "x-synthos-claude-effective-model"
TEXT_ENDPOINTS = {"chat/completions", "responses"}
MODEL_ENDPOINTS = TEXT_ENDPOINTS | {"completions", "responses/compact"}
PLAN_REQUIRED = "Claude 仅限 Ultra 年费会员使用。请前往「升级套餐 / 充值」开通 Ultra 年费。"
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}")
CLAUDE_MEMBERSHIP = "SELECT * FROM public.synthos_claude_membership($1)"
log = logging.getLogger(__name__)


class ClaudeContextLimit(HTTPException):
    def __init__(self):
        super().__init__(413, "Claude 上下文超出限制，请缩短消息、工具参数或新建对话。")


def env_list(values, name, default=""):
    return tuple(dict.fromkeys(value.strip() for value in values.get(name, default).split(",") if value.strip()))


@dataclass(frozen=True)
class ClaudeConfig:
    prefixes: tuple[str, ...]
    annual_month: int
    annual_window: int
    concurrency: int
    queue_ms: int
    history: int
    context: int
    breaker_seconds: int
    fallback: str
    models: tuple[str, ...]
    api_key: str
    redis_url: str

    @classmethod
    def load(cls, values=environ):
        config = cls(
            tuple(prefix.lower() for prefix in env_list(values, "CLAUDE_MODEL_PREFIXES", "claude-")),
            int(values.get("ANNUAL_CLAUDE_MONTHLY_LIMIT", "200")),
            int(values.get("ANNUAL_CLAUDE_5H_LIMIT", "6")),
            int(values.get("CLAUDE_UPSTREAM_MAX_CONCURRENCY", "1")),
            int(values.get("CLAUDE_QUEUE_TIMEOUT_MS", "15000")),
            int(values.get("CLAUDE_MAX_HISTORY_MESSAGES", "8")),
            int(values.get("CLAUDE_MAX_CONTEXT_TOKENS", "12000")),
            int(values.get("CLAUDE_CIRCUIT_BREAKER_TTL_SECONDS", "900")),
            values.get("CLAUDE_FALLBACK_MODEL", "gpt-6.2-sol").strip(),
            env_list(values, "CLAUDE_UPSTREAM_MODELS"),
            values.get("CLAUDE_UPSTREAM_API_KEY", "").strip(),
            values.get("CLAUDE_REDIS_URL", "redis://sub2api-redis:6379/1"),
        )
        if not config.prefixes or any(not MODEL_ID.fullmatch(prefix) for prefix in config.prefixes):
            raise ValueError("CLAUDE_MODEL_PREFIXES must contain model ID prefixes")
        if config.concurrency != 1:
            raise ValueError("CLAUDE_UPSTREAM_MAX_CONCURRENCY must be 1")
        if min(config.annual_month, config.annual_window, config.queue_ms,
               config.history, config.context, config.breaker_seconds) <= 0:
            raise ValueError("Claude quotas, timeouts and context limits must be positive")
        if not MODEL_ID.fullmatch(config.fallback) or config.matches(config.fallback):
            raise ValueError("CLAUDE_FALLBACK_MODEL must be a non-Claude model ID")
        if any(not MODEL_ID.fullmatch(model) or not config.matches(model) for model in config.models):
            raise ValueError("CLAUDE_UPSTREAM_MODELS must list exact Claude model IDs")
        if bool(config.models) != bool(config.api_key):
            raise ValueError("Configure CLAUDE_UPSTREAM_MODELS and CLAUDE_UPSTREAM_API_KEY together")
        return config

    def matches(self, model):
        return isinstance(model, str) and model.strip().lower().startswith(self.prefixes)

    def catalogue(self, tier):
        if tier != "annual":
            return []
        return [
            {"id": model, "object": "model", "owned_by": "anthropic", "name": model,
             "synthos_claude_benefit": {"tier": tier, "limit": self.annual_month, "window_limit": self.annual_window}}
            for model in self.models
        ]


def inspect_models(file, config):
    """Inspect top-level model fields without loading large ordinary chat bodies."""
    claude_model = None
    model_fields = 0
    file.seek(0)
    try:
        for prefix, event, value in ijson.parse(file):
            if prefix == "" and event == "map_key" and value.lower() == "model":
                model_fields += 1
            elif prefix == "model" and event == "string" and config.matches(value):
                claude_model = value.strip()
    except (ijson.JSONError, UnicodeError, ValueError, OverflowError):
        # Sub2API remains responsible for the syntax of ordinary requests.
        if claude_model:
            raise HTTPException(400, "无效的 Claude JSON 请求。") from None
    finally:
        file.seek(0)
    if claude_model and model_fields != 1:
        raise HTTPException(400, "Claude 请求必须有且仅有一个模型字段。")
    return claude_model


class ModelBody:
    def __init__(self):
        self.file = SpooledTemporaryFile(max_size=1024 * 1024)
        self.size = 0

    async def read(self, request, config):
        async for chunk in request.stream():
            self.size += len(chunk)
            if self.size > MAX_BODY_BYTES:
                raise HTTPException(413, "请求内容过大。")
            self.file.write(chunk)
        return await to_thread.run_sync(inspect_models, self.file, config)

    def json(self, config):
        if self.size > max(1024 * 1024, config.context * 16):
            raise HTTPException(413, "Claude 请求体过大，请缩短对话。")
        try:
            return json.load(self.file, object_pairs_hook=unique_pairs,
                             parse_constant=invalid_constant, parse_float=finite_float)
        except (UnicodeError, ValueError, RecursionError):
            raise HTTPException(400, "无效的 Claude JSON 请求。") from None

    async def stream(self):
        self.file.seek(0)
        while chunk := self.file.read(64 * 1024):
            yield chunk


def unique_pairs(pairs):
    result = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("duplicate JSON field")
        result[name] = value
    return result


def invalid_constant(value):
    raise ValueError(value)


def finite_float(value):
    parsed = float(value)
    if not isfinite(parsed):
        raise ValueError("non-finite number")
    return parsed


def encode(payload):
    return json.dumps(payload, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def context_size(payload):
    # UTF-8 bytes conservatively bound text token count. Leave space for
    # protocol conversion, tokenizer framing and upstream system instructions.
    return 256 + len(encode(payload))


def check_text(items):
    for item in items:
        content = item.get("content")
        if isinstance(content, list) and any(
            not isinstance(part, dict) or part.get("type") not in {"text", "input_text", "output_text", "refusal"}
            for part in content
        ):
            raise HTTPException(400, "Claude 专属通道仅接受文本消息，请移除图片、音频或文件。")
        if item.get("type") not in {None, "message", "function_call", "function_call_output", "reasoning"}:
            raise HTTPException(400, "Claude 专属通道需要完整的文本历史。")


def prepare_payload(payload, path, model, config):
    responses = path == "responses"
    if any(payload.get(key) is not None for key in ("previous_response_id", "conversation", "prompt", "context_management")):
        raise HTTPException(400, "Claude 专属通道需要完整的文本历史。")
    field = "input" if responses else "messages"
    history = payload.get(field)
    if responses and isinstance(history, str):
        history = [{"role": "user", "content": history}]
    if not isinstance(history, list) or not history:
        raise HTTPException(400, "Claude 请求缺少对话消息。")
    if any(not isinstance(item, dict) for item in history):
        raise HTTPException(400, "Claude 对话历史格式无效。")

    output_fields = ("max_output_tokens",) if responses else ("max_completion_tokens", "max_tokens")
    output = 2048
    for key in reversed(output_fields):
        if key in payload and payload[key] is not None:
            if type(payload[key]) is not int or payload[key] <= 0:
                raise HTTPException(400, "Claude 输出 Token 上限必须是正整数。")
            output = payload[key]
    payload = {key: value for key, value in payload.items() if key not in output_fields}
    payload["model"] = model
    if responses:
        payload["store"] = False

    instructions = []
    turns = deque()
    for item in history:
        role = item.get("role")
        if role in {"system", "developer"}:
            instructions.append(item)
        else:
            if role == "user" or not turns:
                turns.append([])
            turns[-1].append(item)
    if not turns:
        raise HTTPException(400, "Claude 请求缺少用户消息。")
    # Drop whole older turns so assistant tool calls stay with their results.
    message_count = len(history)
    while len(turns) > 1 and message_count > config.history:
        message_count -= len(turns.popleft())
    while turns:
        kept = instructions + [item for turn in turns for item in turn]
        if len(kept) > config.history:
            break
        payload[field] = kept
        try:
            available = config.context - context_size(payload)
        except (UnicodeError, ValueError, RecursionError):
            raise HTTPException(400, "无效的 Claude JSON 请求。") from None
        if available >= MIN_OUTPUT_TOKENS:
            check_text(kept)
            payload[output_fields[0]] = min(max(output, MIN_OUTPUT_TOKENS), available)
            return payload
        if len(turns) == 1:
            break
        turns.popleft()
    raise ClaudeContextLimit()


ADMIT = """
if redis.call('GET', KEYS[1]) == ARGV[1] then return 'ok' end
if redis.call('EXISTS', KEYS[2]) == 1 then return 'circuit_open' end
local clock = redis.call('TIME')
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
if now >= tonumber(ARGV[5]) then return 'month_rollover' end
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now - tonumber(ARGV[4]))
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[2]) then return 'annual_month' end
if redis.call('ZCARD', KEYS[4]) >= tonumber(ARGV[3]) then return 'annual_window' end
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[6]) then return 'busy' end
redis.call('ZADD', KEYS[3], now, ARGV[1])
redis.call('PEXPIREAT', KEYS[3], ARGV[5])
redis.call('ZADD', KEYS[4], now, ARGV[1])
redis.call('PEXPIRE', KEYS[4], ARGV[4])
return 'ok'
"""
RELEASE = """
if ARGV[2] == 'refund' then
    redis.call('ZREM', KEYS[2], ARGV[1])
    redis.call('ZREM', KEYS[3], ARGV[1])
end
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
"""


def month_window(now):
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    return start.strftime("%Y%m"), int(end.timestamp() * 1000)


@dataclass
class Reservation:
    redis: Redis
    key: str
    quota: str
    short: str
    request_id: str

    async def release(self, refund=False):
        await self.redis.eval(RELEASE, 3, self.key, self.quota, self.short,
                              self.request_id, "refund" if refund else "commit")


class ClaudeStore:
    def __init__(self, redis, config):
        self.redis = redis
        self.config = config
        self.lock = KEY_PREFIX + "upstream:slot"
        self.breaker = KEY_PREFIX + "upstream:circuit"

    async def trip(self, status):
        await self.redis.set(self.breaker, str(status), ex=self.config.breaker_seconds)

    async def admit(self, request, user_id):
        deadline = monotonic() + self.config.queue_ms / 1000
        user = f"{KEY_PREFIX}user:{user_id}:"
        request_id = uuid4().hex
        while True:
            if await request.is_disconnected():
                raise HTTPException(400, "客户端已取消请求。")
            month, expiry = month_window(datetime.now(TOKYO))
            quota = user + "annual:" + month
            short = user + "annual:5h"
            reservation = Reservation(self.redis, self.lock, quota, short, request_id)
            try:
                result = await self.redis.eval(ADMIT, 4, self.lock, self.breaker, quota, short,
                                               request_id, self.config.annual_month, self.config.annual_window,
                                               FIVE_HOURS_MS, expiry, LEASE_MS)
            except (RedisError, CancelledError):
                # A reply can be lost or cancelled after Redis committed the reservation.
                with CancelScope(shield=True):
                    try:
                        await reservation.release(refund=True)
                    except RedisError:
                        log.warning("Unable to undo an unconfirmed Claude reservation")
                raise
            if result == "ok":
                return reservation, None
            if result not in {"busy", "month_rollover"}:
                return None, result
            remaining = deadline - monotonic()
            if remaining <= 0:
                return None, "queue_timeout"
            await sleep(min(0.15, remaining))
            if monotonic() >= deadline:
                return None, "queue_timeout"


class ClaudeCircuitProbe:
    """Recognize a trusted Sub2API SSE comment after output has begun."""

    marker = re.compile(rb"\n: synthos-claude-upstream-status=(401|403|429)\r?\n")

    def __init__(self, store):
        self.store = store
        self.tail = b""
        self.tripped = False

    async def feed(self, chunk):
        if self.tripped:
            return
        data = self.tail + chunk
        self.tail = data[-48:]
        if match := self.marker.search(data):
            self.tripped = True
            try:
                await self.store.trip(int(match[1]))
            except RedisError:
                log.warning("Unable to open Claude circuit after stream failure")
