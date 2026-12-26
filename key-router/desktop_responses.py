"""Keep Sub2API from adding a second model prompt to desktop Responses requests."""

import codecs
import json
import re

from anyio import to_thread
import ijson

from claude_access import unique_pairs

# Codex sends its model prompt as the first developer message in input, after
# optional tool declarations, and leaves instructions out. Sub2API fills a
# missing or blank instructions field with a second copy of that prompt.
# GPT-6.2 and later place instructions after input, where the prompt cache never
# reaches, so any text there is billed in full on every call. Fill the field with
# the opening words of the prompt and leave the request itself as Codex sent it.
INSTRUCTIONS = b'"instructions":"You are Codex.",'
# Model prompts in the catalogue, and the one Codex falls back to for a model it cannot look up.
OPENINGS = ("You are Codex,", "You are a coding agent running in the Codex CLI,")
# Only inspect a bounded prefix as a JSON object. Attachments and extended
# history remain in the original spool and are forwarded without re-encoding.
PREFIX_BYTES = 256 * 1024
INPUT = re.compile(r'"input"\s*:\s*\[\s*')
COMMA = re.compile(r'\s*,\s*')


def _has_instructions(file):
    """Check the entire stream for the field or a repeated one, including after input."""
    file.seek(0)
    names = set()
    for path, event, value in ijson.parse(file):
        if path == "" and event == "map_key":
            name = value.lower()
            if name in names or name == "instructions":
                return True
            names.add(name)
    return False


def instructions_offset(file):
    """Return the byte offset of input when the request needs INSTRUCTIONS before it, or None."""
    file.seek(0)
    try:
        # A prefix can end in the middle of a UTF-8 character.
        head = codecs.getincrementaldecoder("utf-8")().decode(file.read(PREFIX_BYTES))
        match = INPUT.search(head)
        if not match:
            return None
        # Closing the array and object here must yield a complete top-level
        # request prefix. Never extend a nested object with its own "input".
        decoder = json.JSONDecoder(object_pairs_hook=unique_pairs)
        if not isinstance(decoder.decode(head[:match.end()] + "]}"), dict):
            return None
        item, end = decoder.raw_decode(head, match.end())
        if isinstance(item, dict) and item.get("type") == "additional_tools" and item.get("role") == "developer":
            separator = COMMA.match(head, end)
            if not separator:
                return None
            item, _ = decoder.raw_decode(head, separator.end())
        if not isinstance(item, dict) or item.get("type") != "message" or item.get("role") != "developer":
            return None
        parts = item.get("content")
        if not isinstance(parts, list) or not parts or not isinstance(parts[0], dict):
            return None
        text = parts[0].get("text")
        # A custom prompt keeps the current behavior. Never tell it that it is Codex.
        if not isinstance(text, str) or not text.startswith(OPENINGS):
            return None
        return None if _has_instructions(file) else len(head[:match.start()].encode())
    except (ijson.JSONError, ValueError, UnicodeError, OverflowError, RecursionError):
        return None
    finally:
        file.seek(0)


async def desktop_responses_body(captured):
    offset = await to_thread.run_sync(instructions_offset, captured.file)
    if offset:
        yield captured.file.read(offset) + INSTRUCTIONS
    while chunk := captured.file.read(64 * 1024):
        yield chunk
