"""Enforce the registration grant's inference allowance at the billing gateway."""
import json

from fastapi import HTTPException
from starlette.requests import ClientDisconnect

MODEL = "gpt-6.2-sol"
MESSAGE = "免费试用额度仅支持 gpt-6.2-sol 低推理档位，充值或开通套餐后，可使用对应分组开放的模型和推理档位。"
TEXT_PATHS = {"/v1/chat/completions", "/v1/responses",
              "/synthos-developer/v1/chat/completions", "/synthos-developer/v1/responses"}
MAX_BODY_BYTES = 256 * 1024 * 1024  # Sub2API gateway's request body ceiling.


async def trial_for_key(pool, api_key):
    return await pool.fetchval("""
        SELECT EXISTS (
            SELECT 1 FROM public.api_keys k
            JOIN public.synthos_trial_only t ON t.user_id = k.user_id
            WHERE k.key = $1 AND k.deleted_at IS NULL
        )
    """, api_key)


def low_effort_payload(path, payload):
    if not isinstance(payload, dict) or payload.get("model") != MODEL:
        raise HTTPException(403, MESSAGE)
    reasoning = payload.get("reasoning", {})
    if not isinstance(reasoning, dict) or reasoning.get("effort", "low") != "low":
        raise HTTPException(403, MESSAGE)
    if payload.get("reasoning_effort", "low") != "low":
        raise HTTPException(403, MESSAGE)
    if path.endswith("/responses"):
        payload.pop("reasoning_effort", None)
        payload["reasoning"] = {**reasoning, "effort": "low"}
    else:
        if "effort" in reasoning:
            reasoning.pop("effort")
            if not reasoning:
                payload.pop("reasoning")
        payload["reasoning_effort"] = "low"
    return payload


async def trial_request_body(request, path, *, chunks=None):
    if path not in TEXT_PATHS:
        raise HTTPException(403, MESSAGE)
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "试用对话请使用 JSON 请求。")
    body = bytearray()
    try:
        async for chunk in chunks if chunks is not None else request.stream():
            if len(body) + len(chunk) > MAX_BODY_BYTES:
                raise HTTPException(413, "请求内容过大。")
            body.extend(chunk)
        payload = low_effort_payload(path, json.loads(body))
        # Send exactly the object checked above and pin missing effort on background chat tasks.
        return json.dumps(payload, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode()
    except ClientDisconnect:
        raise HTTPException(400, "客户端已取消请求。") from None
    except (UnicodeError, ValueError, RecursionError):
        raise HTTPException(400, "无效的 JSON 对话请求。") from None
