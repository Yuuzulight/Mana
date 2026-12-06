"""#1474: Pure-NumPy / PyTorch-optional streaming chunking, prefix alignment,
crossfade, and bounded sleep helpers shared across TTS providers.
"""
from __future__ import annotations

import time
from typing import Iterable

import numpy as np


def bounded_sleep(seconds: float, max_sleep: float = 0.005) -> None:
    """Sleep at most `max_sleep` seconds so polling loops yield CPU without adding stalls."""
    time.sleep(min(max(0.0, float(seconds)), float(max_sleep)))


def align_chunk_prefix(tokens, features, hop: int, feature_ratio: int = 2):
    """Trim `(tokens, features)` from the start to a whole multiple of `hop` chunks
    (`feature_ratio` feature frames per token), so the first audio chunk needs no padding.
    Returns `(tokens, features)` unchanged when under one chunk or lengths do not line up.
    """
    if tokens is None or features is None or hop is None or hop <= 0:
        return tokens, features
    n = tokens.shape[1] if getattr(tokens, "ndim", 1) >= 2 else len(tokens)
    feat_len = features.shape[1] if getattr(features, "ndim", 1) >= 2 else len(features)
    cut = n % hop
    if not cut or n - cut < hop or feat_len != feature_ratio * n:
        return tokens, features
    tok_out = tokens[:, cut:] if getattr(tokens, "ndim", 1) >= 2 else tokens[cut:]
    feat_out = features[:, feature_ratio * cut:] if getattr(features, "ndim", 1) >= 2 else features[feature_ratio * cut:]
    return tok_out, feat_out


def crossfade_chunks(prev_tail, next_chunk, overlap_samples: int) -> np.ndarray:
    """Linearly crossfade `overlap_samples` between `prev_tail` and `next_chunk`."""
    nxt = np.asarray(next_chunk, dtype=np.float32).reshape(-1)
    if prev_tail is None:
        return nxt
    prev = np.asarray(prev_tail, dtype=np.float32).reshape(-1)
    if len(prev) == 0:
        return nxt
    if len(nxt) == 0:
        return prev
    n = min(int(overlap_samples), len(prev), len(nxt))
    if n <= 0:
        return np.concatenate([prev, nxt])
    fade_in = np.linspace(0.0, 1.0, n, endpoint=False, dtype=np.float32)
    blended = prev[-n:] * (1.0 - fade_in) + nxt[:n] * fade_in
    parts = [prev[:-n], blended, nxt[n:]] if n < len(prev) else [blended, nxt[n:]]
    return np.concatenate(parts)


class StreamingChunker:
    """Buffers generated codec tokens/frames and emits `(tokens_window, core_slice, is_final)`
    chunks with optional smaller first chunk and left/right acoustic context windows.
    Works on Python sequences, NumPy arrays, and PyTorch tensors.
    """

    def __init__(
        self,
        first_chunk_tokens: int = 12,
        chunk_tokens: int = 25,
        left_context_tokens: int = 0,
        right_context_tokens: int = 0,
    ):
        if first_chunk_tokens < 1 or chunk_tokens < 1:
            raise ValueError("first_chunk_tokens and chunk_tokens must be >= 1")
        if left_context_tokens < 0 or right_context_tokens < 0:
            raise ValueError("left_context_tokens and right_context_tokens must be >= 0")
        self.first_chunk_tokens = int(first_chunk_tokens)
        self.chunk_tokens = int(chunk_tokens)
        self.left_context_tokens = int(left_context_tokens)
        self.right_context_tokens = int(right_context_tokens)
        self.reset()

    def reset(self) -> None:
        self._items = []
        self._array_buf = None
        self._cursor = 0
        self._chunk_index = 0

    def _length(self) -> int:
        return len(self._array_buf) if self._array_buf is not None else len(self._items)

    def _slice(self, start: int, end: int):
        if self._array_buf is not None:
            return self._array_buf[start:end]
        return self._items[start:end]

    def _target_size(self) -> int:
        return self.first_chunk_tokens if self._chunk_index == 0 else self.chunk_tokens

    def _emit_ready(self) -> list[tuple]:
        emitted = []
        total = self._length()
        while True:
            target = self._target_size()
            if total - self._cursor < target + self.right_context_tokens:
                break
            core_start = self._cursor
            core_end = core_start + target
            win_start = max(0, core_start - self.left_context_tokens)
            win_end = core_end + self.right_context_tokens
            window = self._slice(win_start, win_end)
            core_slice = slice(core_start - win_start, core_end - win_start)
            emitted.append((window, core_slice, False))
            self._cursor = core_end
            self._chunk_index += 1
        return emitted

    def push(self, token_or_frame) -> list[tuple]:
        """Append a single token/frame and return any newly ready non-final chunks."""
        if self._array_buf is not None:
            self._items = list(self._array_buf)
            self._array_buf = None
        self._items.append(token_or_frame)
        return self._emit_ready()

    def extend(self, seq) -> list[tuple]:
        """Append a batch/sequence of tokens/frames and return any newly ready non-final chunks."""
        if self._length() == 0 and (isinstance(seq, np.ndarray) or hasattr(seq, "detach")):
            self._array_buf = seq
            return self._emit_ready()
        if self._array_buf is not None:
            self._items = list(self._array_buf)
            self._array_buf = None
        self._items.extend(seq)
        return self._emit_ready()

    def flush(self) -> list[tuple]:
        """Flush all remaining buffered tokens into one or more final chunks (`is_final=True` on last)."""
        emitted = []
        total = self._length()
        while self._cursor < total:
            target = self._target_size()
            core_start = self._cursor
            core_end = min(total, core_start + target)
            win_start = max(0, core_start - self.left_context_tokens)
            win_end = min(total, core_end + self.right_context_tokens)
            window = self._slice(win_start, win_end)
            core_slice = slice(core_start - win_start, core_end - win_start)
            is_final = core_end >= total
            emitted.append((window, core_slice, is_final))
            self._cursor = core_end
            self._chunk_index += 1
        return emitted

    def iter_chunks(self, tokens: Iterable) -> Iterable[tuple]:
        """Yield `(tokens_window, core_slice, is_final)` across an iterable or array."""
        self.reset()
        if isinstance(tokens, np.ndarray) or hasattr(tokens, "detach") or isinstance(tokens, (list, tuple)):
            for item in self.extend(tokens):
                yield item
        else:
            for tok in tokens:
                for item in self.push(tok):
                    yield item
        for item in self.flush():
            yield item
