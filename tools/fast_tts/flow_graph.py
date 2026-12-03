# #1454 / #1474: the flow's estimator (CosyVoice2's causal U-Net decoder, CosyVoice3's DiT) as CUDA graphs via
# graph_cache.CudaGraphCache. Its solver calls it once a step, 10 steps a chunk, with the same shapes every time, and
# the first chunk's shapes are the same every request (same prompt, same chunk size), so one graph a shape replays
# nearly every call. A shape that won't capture runs as before.
from __future__ import annotations

import torch

from .graph_cache import CudaGraphCache, autocast_uncached, capture_lock

__all__ = ["capture_lock", "autocast_uncached", "GraphedEstimator", "chunk_mask_without_sync", "enable"]


class GraphedEstimator:
    def __init__(self, estimator, max_graphs=8):
        self.estimator = estimator
        self.max_graphs = max_graphs
        self._cache = CudaGraphCache(
            self._invoke,
            max_graphs=max_graphs,
            warmup_runs=2,
            capture_error_mode="thread_local",
            clone_output=True,
            key_fn=self._key,
        )

    @property
    def graphs(self):
        return self._cache.graphs

    @property
    def eager(self):
        return self._cache.eager

    @staticmethod
    def _key(x, mask, mu, t, spks, cond, streaming=False):
        args = (x, mask, mu, t, spks, cond)
        return (tuple(tuple(a.shape) for a in args), x.dtype, streaming)

    def _invoke(self, x, mask, mu, t, spks, cond, streaming=False):
        return self.estimator(x, mask, mu, t, spks, cond, streaming=streaming)

    def __call__(self, x, mask, mu, t, spks, cond, streaming=False):
        return self._cache(x, mask, mu, t, spks, cond, streaming=streaming)


def chunk_mask_without_sync(xs, masks, use_dynamic_chunk, use_dynamic_left_chunk, decoding_chunk_size, static_chunk_size,
                            num_decoding_left_chunks, enable_full_context=True):
    """CosyVoice's add_optional_chunk_mask for the DiT's calls (no dynamic chunks), without its host sync.

    The original ends with `.item()` on a check that sets all-false rows to true; a sync can't be captured in a graph.
    Setting such rows true is done with a mask here, so the result is the same and no value leaves the GPU.
    """
    from cosyvoice.utils.mask import subsequent_chunk_mask
    assert not use_dynamic_chunk, "the DiT never uses dynamic chunks"
    chunk_masks = masks
    if static_chunk_size > 0:
        chunk = subsequent_chunk_mask(xs.size(1), static_chunk_size, num_decoding_left_chunks, xs.device).unsqueeze(0)
        chunk_masks = masks & chunk
    empty = chunk_masks.sum(dim=-1) == 0
    return chunk_masks | empty.unsqueeze(-1)


def enable(flow):
    """Routes flow.decoder's estimator calls through GraphedEstimator; a TensorRT estimator is left alone."""
    decoder = flow.decoder
    if not isinstance(decoder.estimator, torch.nn.Module) or not torch.cuda.is_available():
        return None
    # CosyVoice3's DiT and CosyVoice2's causal decoder both take the chunk mask with a host sync (see
    # chunk_mask_without_sync). Patched for the graph's sake only; the results are the same.
    for module in ("cosyvoice.flow.DiT.dit", "cosyvoice.flow.decoder"):
        try:
            import importlib
            importlib.import_module(module).add_optional_chunk_mask = chunk_mask_without_sync
        except ImportError:
            pass
    graphed = GraphedEstimator(decoder.estimator)
    forward = decoder.forward_estimator

    def forward_estimator(x, mask, mu, t, spks, cond, streaming=False):
        return graphed(x, mask, mu, t, spks, cond, streaming)
    decoder.forward_estimator = forward_estimator
    decoder.forward_estimator_eager = forward
    return graphed
