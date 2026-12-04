# #1454 / #1474: token sampling for audio-token models on the CPU, from one copy of the probabilities a token,
# instead of a chain of small GPU kernels and syncs. Nucleus (top-k + top-p), optional temperature, masked end
# token while the reply is still too short, optional suppression mask, optional repetition penalty, greedy mode,
# and CosyVoice's repetition-aware fallback (RAS): a token repeated within the last window is masked and the whole
# distribution sampled instead.
from __future__ import annotations

import numpy as np


class CpuSampler:
    def __init__(
        self,
        top_k=25,
        top_p=0.8,
        temperature=1.0,
        eos=None,
        win_size=0,
        tau_r=0.1,
        seed=None,
        repetition_penalty=1.0,
        repetition_window=None,
        suppress_tokens=None,
        do_sample=True,
    ):
        self.top_k, self.top_p, self.temperature = top_k, top_p, temperature
        self.eos, self.win, self.tau = eos, win_size, tau_r
        self.repetition_penalty = float(repetition_penalty)
        self.repetition_window = repetition_window
        self.suppress_tokens = tuple(suppress_tokens) if suppress_tokens is not None else ()
        self.do_sample = bool(do_sample)
        self.rng = np.random.default_rng(seed)

    def _prepare(self, p, mask_eos, decoded=None):
        p = np.asarray(p, dtype=np.float64)
        mutated = False
        if self.suppress_tokens:
            p = p.copy()
            mutated = True
            valid = [t for t in self.suppress_tokens if 0 <= t < len(p)]
            if valid:
                p[valid] = 0.0
        if self.repetition_penalty != 1.0 and decoded:
            hist = decoded[-self.repetition_window:] if self.repetition_window else decoded
            if hist:
                if not mutated:
                    p = p.copy()
                    mutated = True
                uniq = np.unique(np.asarray(hist, dtype=np.int64))
                uniq = uniq[(uniq >= 0) & (uniq < len(p))]
                if len(uniq) > 0:
                    p[uniq] = p[uniq] / self.repetition_penalty
        if self.temperature != 1.0 and self.do_sample:
            p = np.power(p, 1.0 / self.temperature)
            mutated = True
        if mask_eos and self.eos is not None:   # a -inf score before the softmax: drop it and renormalise
            if not mutated:
                p = p.copy()
            p[self.eos] = 0.0
        total = p.sum()
        if total <= 0:
            # Degenerate mask fallback: uniform over non-suppressed positions, or full vocab if everything is masked.
            p = np.ones_like(p, dtype=np.float64)
            if self.suppress_tokens:
                valid = [t for t in self.suppress_tokens if 0 <= t < len(p)]
                if valid:
                    p[valid] = 0.0
            if mask_eos and self.eos is not None:
                p[self.eos] = 0.0
            total = p.sum()
            if total <= 0:
                p = np.ones_like(p, dtype=np.float64)
                total = float(len(p))
        return p / total

    def candidates(self, p, mask_eos=False, decoded=None):
        """The tokens nucleus sampling chooses among and their weights: the most likely first, kept while the
        probability before each is under top_p and there are fewer than top_k."""
        p = self._prepare(p, mask_eos, decoded=decoded)
        k = len(p) if (self.top_k is None or self.top_k <= 0 or self.top_k >= len(p)) else self.top_k
        order = np.argsort(-p, kind="stable")[:k]
        top = p[order]
        keep = (np.cumsum(top) - top) < self.top_p
        if not np.any(keep):
            keep[0] = True
        return order[keep], top[keep], p

    def __call__(self, p, decoded=(), mask_eos=False):
        if not self.do_sample:
            prepared = self._prepare(p, mask_eos, decoded=decoded)
            return int(np.argmax(prepared))
        cand, w, prepared = self.candidates(p, mask_eos, decoded=decoded)
        token = int(cand[self.rng.choice(len(cand), p=w / w.sum())])
        if self.win and decoded[-self.win:].count(token) >= self.win * self.tau:
            q = prepared.copy()
            q[token] = 0.0
            qs = q.sum()
            if qs > 0:
                token = int(self.rng.choice(len(q), p=q / qs))
        return token
