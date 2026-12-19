import os
from typing import List, Optional
from langchain_groq import ChatGroq


def get_groq_api_keys() -> List[str]:
    """Collect unique Groq API keys from GROQ_API_KEY, GROQ_API_KEY_2..5, and GROQ_API_KEYS."""
    keys: List[str] = []
    seen = set()

    def _add(raw: Optional[str]):
        clean = str(raw or "").strip()
        if not clean or clean in seen:
            return
        seen.add(clean)
        keys.append(clean)

    _add(os.getenv("GROQ_API_KEY"))
    for i in range(2, 6):
        _add(os.getenv(f"GROQ_API_KEY_{i}"))
    for extra in str(os.getenv("GROQ_API_KEYS", "")).split(","):
        _add(extra)

    return keys


def build_chat_groq(model: str, api_key: Optional[str] = None, **kwargs) -> ChatGroq:
    if api_key:
        return ChatGroq(model=model, api_key=api_key, **kwargs)
    return ChatGroq(model=model, **kwargs)


def build_chat_groq_with_key_fallbacks(model: str, **kwargs):
    """Build a ChatGroq runnable that automatically fails over across configured GROQ_API_KEY_* keys."""
    keys = get_groq_api_keys()
    if len(keys) <= 1:
        return build_chat_groq(model=model, api_key=keys[0] if keys else None, **kwargs)

    instances = [build_chat_groq(model=model, api_key=k, **kwargs) for k in keys]
    return instances[0].with_fallbacks(instances[1:])
