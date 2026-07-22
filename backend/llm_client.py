"""Provider-agnostic LLM client for the voice assistant's "brain".

No provider is wired in yet — pick one (Anthropic, OpenAI, etc.), set
LLM_PROVIDER + LLM_API_KEY in backend/.env, and fill in _call_provider()
below. Until then, get_response() returns a clear placeholder message
instead of crashing the voice pipeline.
"""

import os
from typing import Optional

LLM_PROVIDER = os.environ.get("LLM_PROVIDER", "").strip().lower()
LLM_API_KEY = os.environ.get("LLM_API_KEY", "").strip()

AVAILABLE = bool(LLM_PROVIDER and LLM_API_KEY)

SYSTEM_PROMPT = (
    "You are the voice assistant embedded in a small home companion robot. "
    "Keep replies short — one to three sentences — since they are spoken aloud."
)


async def get_response(transcript: str, history: Optional[list] = None) -> str:
    """Return a spoken-style reply to `transcript`.

    `history` is a list of {"role": "user"|"assistant", "content": str}
    turns, oldest first.
    """
    if not transcript.strip():
        return "I didn't catch that — could you say it again?"
    if not AVAILABLE:
        return (
            "Voice AI isn't configured yet — set LLM_PROVIDER and LLM_API_KEY "
            "in backend/.env to enable real responses."
        )
    try:
        return await _call_provider(transcript, history or [])
    except NotImplementedError:
        return f"LLM provider '{LLM_PROVIDER}' is selected but not implemented yet."
    except Exception as e:
        return f"LLM error: {e}"


async def _call_provider(transcript: str, history: list) -> str:
    """Fill this in once a provider is chosen (Anthropic/OpenAI/etc.)."""
    raise NotImplementedError(f"LLM_PROVIDER={LLM_PROVIDER!r} not implemented yet")
