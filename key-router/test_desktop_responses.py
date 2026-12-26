"""Desktop Responses Lite normalization, independent of network and model calls."""

from io import BytesIO
import json

from desktop_responses import INSTRUCTIONS, instructions_offset

PROMPT = {"type": "message", "role": "developer", "id": "msg_1",
          "content": [{"type": "input_text", "text": "You are Codex, an agent.\n中文 with \\ escapes and \"input\": ["}]}
TOOLS = {"type": "additional_tools", "role": "developer", "id": "at_1", "tools": [{"input": []}]}
USER = {"role": "user", "content": "hello"}


def encode(body):
    return json.dumps(body, ensure_ascii=False, indent=2).encode()


def rewrite(raw):
    offset = instructions_offset(BytesIO(raw))
    return raw if offset is None else raw[:offset] + INSTRUCTIONS + raw[offset:]


def test_model_prompt_stays_in_input_for_every_model():
    for model in ("gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "a-later-model"):
        for items in ([PROMPT, USER], [TOOLS, PROMPT, USER], [PROMPT]):
            body = {"model": model, "input": items, "stream": True}
            assert json.loads(rewrite(encode(body))) == dict(body, instructions="You are Codex.")
    fallback = dict(PROMPT, content=[{"type": "input_text", "text": "You are a coding agent running in the Codex CLI, a"}])
    body = {"model": "uncatalogued", "input": [fallback, USER]}
    assert json.loads(rewrite(encode(body))) == dict(body, instructions="You are Codex.")


def test_other_requests_are_not_rewritten():
    body = {"model": "gpt-6.2-sol", "input": [PROMPT, USER], "stream": True}

    def prompt(**fields):
        return dict(body, input=[dict(PROMPT, **fields), USER])

    for obj in [
        dict(body, instructions="custom"), dict(body, instructions=""), dict(body, instructions=None),
        dict(body, Instructions="custom"),
        prompt(role="user"), prompt(type="reasoning"), prompt(content=[]), prompt(content="You are Codex, text"),
        prompt(content=[{"type": "input_text", "text": "You are a custom assistant."}]),
        prompt(content=[{"type": "input_image"}]),
        dict(body, input=[USER, PROMPT]), dict(body, input=[TOOLS]), dict(body, input=[]),
        dict(body, input="Reply OK."), dict(body, input=[None, USER]),
        {"wrapper": body}, [body],
    ]:
        raw = encode(obj)
        assert rewrite(raw) == raw
    for raw in (b"bad", encode(body)[:-1], encode(body)[:-1] + b',"input":[]}', b'{"input": ['):
        assert rewrite(raw) == raw


def test_large_history_and_output_limit_are_preserved_verbatim():
    body = {"model": "gpt-6.2-sol", "input": [PROMPT, {"role": "user", "content": "问" * 500_000}],
            "max_output_tokens": 160, "stream": False}
    raw = encode(body)
    result = rewrite(raw)
    assert result.replace(INSTRUCTIONS, b"", 1) == raw
    assert json.loads(result) == dict(body, instructions="You are Codex.")
