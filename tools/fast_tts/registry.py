"""#1474: Backend resolution registry across TTS providers.

Preserves existing proven defaults (CosyVoice3 -> fast_tts, Qwen3-TTS -> faster_qwen3_tts,
Fish Speech -> compile) while allowing opt-in switching via environment variables.
"""
from __future__ import annotations

import os
from typing import Mapping

PROVIDER_DEFAULTS: dict[str, str] = {
    "cosyvoice3": "fast_tts",
    "qwen3tts": "faster_qwen3_tts",
    "fish": "compile",
}

_PROVIDER_ALIASES: dict[str, str] = {
    "cosyvoice": "cosyvoice3",
    "cosyvoice3": "cosyvoice3",
    "qwen3": "qwen3tts",
    "qwen3tts": "qwen3tts",
    "qwen3-tts": "qwen3tts",
    "fish": "fish",
    "fish_speech": "fish",
    "fish-speech": "fish",
    "s1-mini": "fish",
}

_PROVIDER_ENV_VARS: dict[str, str] = {
    "cosyvoice3": "COSYVOICE3_TTS_FAST_BACKEND",
    "qwen3tts": "QWEN3_TTS_FAST_BACKEND",
    "fish": "FISH_TTS_FAST_BACKEND",
}

_VALID_BACKENDS: dict[str, tuple[str, ...]] = {
    "cosyvoice3": ("fast_tts", "eager"),
    "qwen3tts": ("faster_qwen3_tts", "fast_tts", "eager"),
    "fish": ("compile", "fast_tts", "eager"),
}


def normalize_provider(provider: str) -> str:
    key = (provider or "").strip().lower()
    canonical = _PROVIDER_ALIASES.get(key)
    if canonical is None:
        raise ValueError(f"Unknown TTS provider {provider!r}; expected one of {sorted(PROVIDER_DEFAULTS)}")
    return canonical


def resolve_backend(provider: str, env: Mapping[str, str] | None = None) -> str:
    """Resolve the active fast backend for `provider` from `env` (defaults to `os.environ`)."""
    canonical = normalize_provider(provider)
    env_map = os.environ if env is None else env
    env_var = _PROVIDER_ENV_VARS[canonical]
    raw = str(env_map.get(env_var, "")).strip().lower()
    if not raw or raw == "auto":
        return PROVIDER_DEFAULTS[canonical]
    valid = _VALID_BACKENDS[canonical]
    if raw not in valid:
        raise ValueError(f"Invalid {env_var}={raw!r} for {canonical}; expected 'auto' or one of {valid}")
    return raw
