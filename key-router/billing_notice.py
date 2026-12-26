import json
import logging

import asyncpg
import httpx


BILLING_MODE_HEADER = "x-synthos-billing-mode"
BILLING_NOTICE_HEADER = "x-synthos-billing-notice"
MAX_COMPLETION_PROBE = 1024 * 1024
ASSISTANT_OUTPUT_FIELDS = ("content", "reasoning_content", "reasoning", "refusal", "tool_calls", "function_call")
log = logging.getLogger(__name__)


def billing_mode(response):
    values = response.headers.get_list(BILLING_MODE_HEADER)
    if response.is_success and len(values) == 1 and values[0] in {"subscription", "paygo", "paygo-fallback"}:
        return values[0]
    return None


class ChatCompletionProbe:
    """Observe valid output without altering the bytes forwarded to the chat."""

    def __init__(self, content_type):
        mime = content_type.split(";", 1)[0].strip().lower()
        self.sse = mime == "text/event-stream"
        self.stopped = mime not in {"text/event-stream", "application/json"}
        self.buffer = bytearray()

    def feed(self, chunk):
        if self.stopped:
            return False
        self.buffer.extend(chunk)
        if self.sse:
            lines = self.buffer.split(b"\n")
            self.buffer = lines.pop()
            for line in lines:
                if line.startswith(b"data:") and self.accepted(line[5:].strip()):
                    return True
                if self.stopped:
                    return False
        if len(self.buffer) > MAX_COMPLETION_PROBE:
            self.stopped = True
            self.buffer.clear()
        return False

    def finish(self):
        return not self.sse and not self.stopped and self.accepted(self.buffer)

    def accepted(self, payload):
        try:
            result = json.loads(payload)
        except (ValueError, RecursionError):
            return False
        if not isinstance(result, dict):
            return False
        if result.get("error") is not None:
            self.stopped = True
            return False
        choices = result.get("choices")
        if not isinstance(choices, list):
            return False
        for choice in choices:
            if not isinstance(choice, dict):
                continue
            part = choice.get("delta") if self.sse else choice.get("message")
            if isinstance(part, dict):
                for name in ASSISTANT_OUTPUT_FIELDS:
                    value = part.get(name)
                    if (isinstance(value, str) and value.strip()) or (isinstance(value, (dict, list)) and value):
                        return True
        return False


async def notify_billing_transition(state, webui, user_id, email, mode, request_at):
    try:
        notify = await state.synthos_db.fetchval(
            "SELECT public.synthos_record_chat_billing($1, $2, $3, $4)",
            user_id, email, mode, request_at, timeout=2,
        )
        if notify:
            response = await state.http.post(
                webui + "/api/v1/synthos/internal/billing-fallback",
                headers={"X-SynthOS-Service": state.synthos_web},
                json={"user_id": str(user_id), "email": email}, timeout=2,
            )
            response.raise_for_status()
    except (asyncpg.PostgresError, httpx.HTTPError, OSError, TimeoutError):
        log.warning("Unable to deliver SynthOS billing transition notification")
