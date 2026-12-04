# #1454 / #1474: the autoregressive part of a token-based TTS model, fast on Windows: a Hugging Face decoder-only
# backbone (Qwen2/2.5/3, Llama, ...) on a fixed-size KV cache, one decode step captured as a CUDA graph and replayed
# per token. Supports both transformers 4.x and 5.x StaticCache, optional head/embed, attention mask tables / RoPE
# position_ids, and automatic CPU/eager fallback.
from __future__ import annotations

import inspect
import numpy as np
import torch
from transformers import StaticCache

from .graph_cache import autocast_uncached, capture_lock


_STATIC_CACHE_HAS_BATCH = "max_batch_size" in inspect.signature(StaticCache.__init__).parameters


def ensure_static_cache_initialized(cache, config, device, dtype):
    """Force lazy initialization of transformers 5.x StaticCache layers before graph capture."""
    layers = getattr(cache, "layers", None)
    if not layers:
        return
    num_kv_heads = getattr(config, "num_key_value_heads", None) or getattr(config, "num_attention_heads", 1)
    head_dim = getattr(config, "head_dim", None) or (config.hidden_size // getattr(config, "num_attention_heads", 1))
    dummy = torch.zeros(1, num_kv_heads, 1, head_dim, dtype=dtype, device=device)
    for layer in layers:
        if hasattr(layer, "is_initialized") and not layer.is_initialized:
            layer.lazy_initialization(dummy, dummy)


def build_static_cache(config, max_cache_len, device, dtype):
    """Create a StaticCache compatible with both transformers 4.x and 5.x."""
    params = inspect.signature(StaticCache.__init__).parameters
    if "max_batch_size" in params:
        return StaticCache(
            config=config,
            max_batch_size=1,
            max_cache_len=max_cache_len,
            device=device,
            dtype=dtype,
        )
    cache = StaticCache(config=config, max_cache_len=max_cache_len)
    ensure_static_cache_initialized(cache, config, device, dtype)
    return cache


class GraphDecoder:
    """backbone: the decoder taking inputs_embeds / cache_position / past_key_values (e.g. Qwen2Model).
    head: optional hidden state (1, H) -> logits (1, V). When None, prefill()/step()/step_embed() return hidden states.
    embed: optional nn.Embedding for the tokens it generates (required for step(token, ...); optional for step_embed()).
    prefill() and step()/step_embed() give the next token's probabilities (NumPy) or hidden states (Tensor).
    """

    def __init__(
        self,
        backbone,
        head=None,
        embed=None,
        max_cache_len=4096,
        dtype=torch.bfloat16,
        device="cuda",
        use_attention_mask=False,
        position_ids_dim=None,
    ):
        self.backbone, self.head, self.embed = backbone, head, embed
        self.max_cache_len, self.dtype = max_cache_len, dtype
        self.device = device
        self._is_cuda = torch.device(device).type == "cuda" and torch.cuda.is_available()
        config = backbone.config
        self.config = config
        self.cache = build_static_cache(config, max_cache_len=max_cache_len, device=device, dtype=dtype)
        self.emb = torch.zeros(1, 1, config.hidden_size, device=device, dtype=dtype)
        self.pos = torch.zeros(1, dtype=torch.long, device=device)

        self.use_attention_mask = use_attention_mask or (not _STATIC_CACHE_HAS_BATCH)
        self.attn_mask = None
        self.attn_mask_table = None
        self._mask_key = None

        self.position_ids_dim = position_ids_dim
        if position_ids_dim:
            self.rope_deltas = torch.zeros(1, 1, dtype=torch.float32, device=device)
            self.position_ids = torch.zeros(position_ids_dim, 1, 1, dtype=torch.float32, device=device)
        elif not _STATIC_CACHE_HAS_BATCH:
            self.rope_deltas = None
            self.position_ids = torch.zeros(1, 1, dtype=torch.long, device=device)
        else:
            self.rope_deltas = None
            self.position_ids = None

        self.graph, self.probs, self.hidden_out, self.pinned = None, None, None, None
        self._capture_failed = False

    def build_attention_masks(self, attention_mask: torch.Tensor | None = None):
        """Precompute static causal (and optional sliding-window) masks for positions 0..max_cache_len-1."""
        max_len = self.max_cache_len
        self.attn_mask_table = [None] * max_len
        key_positions = torch.arange(max_len, device=self.device)
        min_value = torch.finfo(self.dtype).min
        padding = None if attention_mask is None else attention_mask.to(self.device).to(torch.bool)
        sliding_window = getattr(self.config, "sliding_window", None)

        for i in range(max_len):
            allowed = key_positions <= i
            if sliding_window is not None:
                allowed = allowed & (key_positions > i - sliding_window)
            allowed = allowed.unsqueeze(0) if padding is None else allowed.unsqueeze(0) & padding
            full = torch.where(
                allowed,
                torch.zeros((), dtype=self.dtype, device=self.device),
                torch.full((), min_value, dtype=self.dtype, device=self.device),
            )
            self.attn_mask_table[i] = full.unsqueeze(1).unsqueeze(1)

        if self.attn_mask is None:
            self.attn_mask = self.attn_mask_table[0].clone()
        else:
            self.attn_mask.copy_(self.attn_mask_table[0])
        self.use_attention_mask = True

    def set_generation_state(self, attention_mask: torch.Tensor | None = None, rope_deltas: torch.Tensor | None = None):
        """Configure padding-aware attention masks and optional RoPE deltas for decode steps."""
        mask_key = None
        full_attention_mask = None
        if attention_mask is not None:
            pad_counts = (attention_mask == 0).sum(dim=-1)
            mask_key = tuple(pad_counts.tolist())
            full_attention_mask = torch.ones(
                attention_mask.shape[0],
                self.max_cache_len,
                dtype=attention_mask.dtype,
                device=self.device,
            )
            for b, pads in enumerate(pad_counts.tolist()):
                if pads > 0:
                    full_attention_mask[b, :pads] = 0
        if self.attn_mask_table is None or mask_key != self._mask_key:
            self.build_attention_masks(full_attention_mask)
            self._mask_key = mask_key
        if self.rope_deltas is not None:
            if rope_deltas is None:
                self.rope_deltas.zero_()
            else:
                if rope_deltas.dim() == 1:
                    rope_deltas = rope_deltas.unsqueeze(1)
                self.rope_deltas.copy_(rope_deltas.to(self.rope_deltas.device, dtype=self.rope_deltas.dtype))

    def prefill_kv(self, past_key_values) -> int:
        """Copy an external DynamicCache from a model-specific prefill into StaticCache."""
        self.cache.reset()
        ensure_static_cache_initialized(self.cache, self.config, self.device, self.dtype)
        seq_len = 0
        layers = getattr(past_key_values, "layers", None)
        num_layers = self.config.num_hidden_layers
        for li in range(num_layers):
            if layers is not None:
                k, v = layers[li].keys, layers[li].values
            else:
                k, v = past_key_values[li]
            seq_len = k.shape[2]
            if seq_len >= self.max_cache_len:
                raise ValueError(f"a {seq_len}-token prompt doesn't fit the {self.max_cache_len}-token cache")
            cache_pos = torch.arange(seq_len, device=self.device)
            self.cache.update(k.to(self.device, self.dtype), v.to(self.device, self.dtype), li, {"cache_position": cache_pos})
        return seq_len

    def _forward(self, embeds, positions, attention_mask=None, position_ids=None):
        kwargs = {
            "inputs_embeds": embeds,
            "cache_position": positions,
            "past_key_values": self.cache,
            "use_cache": True,
        }
        if attention_mask is not None:
            kwargs["attention_mask"] = attention_mask
        if position_ids is not None:
            kwargs["position_ids"] = position_ids
        h = self.backbone(**kwargs).last_hidden_state
        if self.head is None:
            return h
        return self.head(h[:, -1]).float().softmax(dim=-1)[0]

    def _host(self, probs):
        if not self._is_cuda or not probs.is_cuda:
            return probs.detach().cpu().numpy().astype(np.float64)
        if self.pinned is None:
            self.pinned = torch.empty(probs.shape[0], dtype=torch.float32, pin_memory=True)
        self.pinned.copy_(probs, non_blocking=True)
        torch.cuda.current_stream().synchronize()
        return self.pinned.numpy().astype(np.float64)

    @torch.inference_mode()
    def prefill(self, embeds, attention_mask=None, position_ids=None):
        """The prompt's embeddings (1, T, H); returns (probabilities_or_hidden, the next position)."""
        self.cache.reset()
        ensure_static_cache_initialized(self.cache, self.config, self.device, self.dtype)
        n = embeds.shape[1]
        if n >= self.max_cache_len:
            raise ValueError(f"a {n}-token prompt doesn't fit the {self.max_cache_len}-token cache")
        positions = torch.arange(n, device=self.device, dtype=torch.long)
        attn = attention_mask.to(self.device) if attention_mask is not None else None
        pos_ids = position_ids.to(self.device) if position_ids is not None else None
        out = self._forward(embeds.to(self.device, self.dtype), positions, attention_mask=attn, position_ids=pos_ids)
        if self.head is None:
            return out, n
        return self._host(out), n

    def _prepare_step_state(self, embed_tensor, position, attention_mask=None, position_ids=None):
        self.emb.copy_(embed_tensor.to(self.device, self.dtype).reshape(1, 1, -1))
        self.pos.fill_(position)
        if attention_mask is not None:
            if self.attn_mask is None:
                self.attn_mask = attention_mask.to(self.device, self.dtype).clone()
            else:
                self.attn_mask.copy_(attention_mask.to(self.device, self.dtype))
        elif self.attn_mask_table is not None:
            self.attn_mask.copy_(self.attn_mask_table[position])
        if position_ids is not None:
            if self.position_ids is None:
                self.position_ids = position_ids.to(self.device).clone()
            else:
                self.position_ids.copy_(position_ids.to(self.device, self.position_ids.dtype))
        elif self.position_ids is not None and self.rope_deltas is not None:
            delta = self.rope_deltas + self.pos[0].to(self.rope_deltas.dtype)
            self.position_ids.copy_(delta.unsqueeze(0).expand(self.position_ids_dim, -1, -1))
        elif self.position_ids is not None:
            self.position_ids.copy_(self.pos.view(1, 1))

    @torch.inference_mode()
    def step_embed(self, embed_tensor, position, attention_mask=None, position_ids=None):
        """Step with an arbitrary embedding tensor (e.g. summed multi-codebook embeddings) at `position`."""
        self._prepare_step_state(embed_tensor, position, attention_mask=attention_mask, position_ids=position_ids)
        if self._is_cuda and not self._capture_failed:
            if self.graph is None:
                try:
                    ensure_static_cache_initialized(self.cache, self.config, self.device, self.dtype)
                    if self.use_attention_mask and self.attn_mask_table is None and self.attn_mask is None:
                        self.build_attention_masks()
                    with capture_lock, autocast_uncached():
                        side = torch.cuda.Stream()
                        side.wait_stream(torch.cuda.current_stream())
                        with torch.cuda.stream(side):
                            for _ in range(3):   # warm-up; writes only the slot the real step writes next
                                self._forward(self.emb, self.pos, attention_mask=self.attn_mask, position_ids=self.position_ids)
                        torch.cuda.current_stream().wait_stream(side)
                        self.graph = torch.cuda.CUDAGraph()
                        with torch.cuda.graph(self.graph, capture_error_mode="thread_local"):
                            out = self._forward(self.emb, self.pos, attention_mask=self.attn_mask, position_ids=self.position_ids)
                        if self.head is None:
                            self.hidden_out = out
                        else:
                            self.probs = out
                except Exception:
                    self.graph = None
                    self._capture_failed = True
            if self.graph is not None:
                self.graph.replay()
                return self.hidden_out.clone() if self.head is None else self._host(self.probs)

        out = self._forward(self.emb, self.pos, attention_mask=self.attn_mask, position_ids=self.position_ids)
        return out if self.head is None else self._host(out)

    @torch.inference_mode()
    def step(self, token, position, attention_mask=None, position_ids=None):
        """The token just chosen, at position; returns the next token's probabilities (or hidden states if head=None)."""
        if self.embed is None:
            raise ValueError("GraphDecoder.step() requires an embedding table; use step_embed() when embed=None")
        return self.step_embed(self.embed.weight[token], position, attention_mask=attention_mask, position_ids=position_ids)


def generate(decoder, sampler, prompt_embeds, max_len, stop_ids, min_len=0):
    """Yields tokens until a stop token, max_len, or the cache is full."""
    probs, position = decoder.prefill(prompt_embeds)
    out = []
    for i in range(min(max_len, decoder.max_cache_len - position)):
        token = sampler(probs, out, mask_eos=i < min_len)
        if token in stop_ids:
            return
        yield token
        out.append(token)
        probs = decoder.step(token, position)
        position += 1
