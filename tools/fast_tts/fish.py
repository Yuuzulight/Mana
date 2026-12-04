"""#1474: Fish Speech (S1-mini) adapter on the universal fast_tts runtime.

Replaces or complements torch.compile with StaticStepGraph for `decode_one_token_ar`
and provides StreamingChunker-based incremental DAC waveform decoding (`stream_decode_codes`),
with clean CPU/eager fallback and automatic reset on device park/unpark.
"""
from __future__ import annotations

import functools
from typing import Any, Callable, Generator, Iterable

import numpy as np
import torch

from .graph_cache import StaticStepGraph
from .streaming import StreamingChunker, crossfade_chunks


def _sample_fish_token(logits, temperature, top_p, repetition_penalty, previous_tokens):
    logits = logits[0, -1]
    if previous_tokens is not None:
        previous_tokens = previous_tokens.long()
        scores = logits.gather(-1, previous_tokens)
        scores = torch.where(scores < 0, scores * repetition_penalty, scores / repetition_penalty)
        logits = logits.scatter(-1, previous_tokens, scores)

    sorted_logits, sorted_indices = torch.sort(logits, descending=True)
    remove = sorted_logits.softmax(dim=-1).cumsum(dim=-1) > top_p
    # The upstream Python scalar assignment synchronizes during CUDA capture on Windows.
    remove[:1].zero_()
    remove = remove.scatter(-1, sorted_indices, remove)
    probs = (logits.masked_fill(remove, -torch.inf) / temperature.clamp_min(1e-5)).softmax(dim=-1)
    noise = torch.empty_like(probs).exponential_(1)
    return (probs / noise).argmax(dim=-1, keepdim=True).to(torch.int)


def _decode_fish_graph_step(
    model,
    x,
    input_pos,
    temperature,
    top_p,
    repetition_penalty,
    audio_masks,
    audio_parts,
    previous_tokens,
):
    """Fish S1-mini single-token decode with all scalar writes and positions created on-device."""
    result = model.forward_generate(x, input_pos, audio_masks=audio_masks, audio_parts=audio_parts)
    first_history = previous_tokens[:, 0] if previous_tokens is not None else None
    first = _sample_fish_token(result.logits, temperature, top_p, repetition_penalty, first_history)
    codebooks = [first, (first - model.tokenizer.semantic_begin_id).clamp_min(0)]

    for layer in model.fast_layers:
        layer.attention.kv_cache.k_cache.zero_()
        layer.attention.kv_cache.v_cache.zero_()

    fast_pos = torch.zeros(1, dtype=torch.long, device=x.device)
    model.forward_generate_fast(result.hidden_states, fast_pos)
    for codebook_idx in range(1, model.config.num_codebooks):
        fast_pos.fill_(codebook_idx)
        hidden = model.fast_embeddings(codebooks[-1])
        logits = model.forward_generate_fast(hidden, fast_pos)
        history = previous_tokens[codebook_idx + 1] if previous_tokens is not None else None
        codebooks.append(_sample_fish_token(logits[..., :1024], temperature, top_p, repetition_penalty, history))
    return torch.stack(codebooks, dim=1).T


def _kv_cache_signature(model) -> tuple:
    """Cheap pointer/device fingerprint so park/unpark cache reallocations trigger re-capture."""
    sig = []
    layers = getattr(model, "layers", None)
    if layers:
        attn = getattr(layers[0], "attention", None)
        kv = getattr(attn, "kv_cache", None)
        if kv is not None and getattr(kv, "k_cache", None) is not None:
            k = kv.k_cache
            sig.append((k.device.type, k.data_ptr(), tuple(k.shape)))
    return tuple(sig)


def wrap_decode_one_token(
    decode_one_token_fn: Callable[..., torch.Tensor],
    device: str | torch.device | None = None,
    warmup_runs: int = 2,
) -> Callable[..., torch.Tensor]:
    """Wrap Fish Speech's `decode_one_token_ar` in a StaticStepGraph for single-token decode steps.

    Prefill calls (`x.shape[-1] != 1`), CPU tensors, or failed graph captures fall back to eager execution.
    """
    native_fish_decode = (
        getattr(decode_one_token_fn, "__module__", None) == "fish_speech.models.text2semantic.inference"
        and getattr(decode_one_token_fn, "__name__", None) == "decode_one_token_ar"
    )
    step_graph = StaticStepGraph(
        _decode_fish_graph_step if native_fish_decode else decode_one_token_fn,
        static_inputs=None,
        warmup_runs=warmup_runs,
        device=device,
        clone_output=True,
    )
    last_sig: list[tuple] = [()]

    @functools.wraps(decode_one_token_fn)
    def wrapped(
        model,
        x: torch.Tensor,
        input_pos: torch.Tensor,
        temperature: torch.Tensor,
        top_p: torch.Tensor,
        repetition_penalty: torch.Tensor,
        audio_masks: torch.Tensor | None = None,
        audio_parts: torch.Tensor | None = None,
        previous_tokens: torch.Tensor | None = None,
    ) -> torch.Tensor:
        is_prefill = x.ndim >= 1 and x.shape[-1] != 1
        needs_native_path = native_fish_decode and (not x.is_cuda or audio_parts is not None)
        if is_prefill or needs_native_path:
            return decode_one_token_fn(
                model=model,
                x=x,
                input_pos=input_pos,
                temperature=temperature,
                top_p=top_p,
                repetition_penalty=repetition_penalty,
                audio_masks=audio_masks,
                audio_parts=audio_parts,
                previous_tokens=previous_tokens,
            )
        sig = _kv_cache_signature(model)
        if step_graph.captured and sig != last_sig[0]:
            step_graph.reset()
        last_sig[0] = sig
        return step_graph.run(
            model=model,
            x=x,
            input_pos=input_pos,
            temperature=temperature,
            top_p=top_p,
            repetition_penalty=repetition_penalty,
            audio_masks=audio_masks,
            audio_parts=audio_parts,
            previous_tokens=previous_tokens,
        )

    wrapped.step_graph = step_graph
    wrapped.eager_fn = decode_one_token_fn
    return wrapped


class FishFastAdapter:
    """Universal fast_tts adapter for Fish Speech DualARTransformer + DAC decoder."""

    def __init__(
        self,
        llama_model: Any = None,
        decoder_model: Any = None,
        decode_one_token_fn: Callable[..., torch.Tensor] | None = None,
        device: str | torch.device | None = None,
        warmup_runs: int = 2,
        first_chunk_tokens: int = 16,
        chunk_tokens: int = 32,
        left_context_tokens: int = 8,
        right_context_tokens: int = 0,
        overlap_samples: int = 256,
        sample_rate: int | None = None,
    ):
        self.llama_model = llama_model
        self.decoder_model = decoder_model
        self.device = device
        self.warmup_runs = warmup_runs
        self.first_chunk_tokens = int(first_chunk_tokens)
        self.chunk_tokens = int(chunk_tokens)
        self.left_context_tokens = int(left_context_tokens)
        self.right_context_tokens = int(right_context_tokens)
        self.overlap_samples = int(overlap_samples)
        self.sample_rate = sample_rate or self._infer_sample_rate(decoder_model)
        self.decode_one_token = (
            wrap_decode_one_token(decode_one_token_fn, device=device, warmup_runs=warmup_runs)
            if decode_one_token_fn is not None
            else None
        )

    @staticmethod
    def _infer_sample_rate(decoder_model) -> int:
        if decoder_model is None:
            return 44100
        spec = getattr(decoder_model, "spec_transform", None)
        if spec is not None and getattr(spec, "sample_rate", None) is not None:
            return int(spec.sample_rate)
        return int(getattr(decoder_model, "sample_rate", 44100))

    def wrap_decode_one_token(
        self,
        decode_one_token_fn: Callable[..., torch.Tensor],
        warmup_runs: int | None = None,
    ) -> Callable[..., torch.Tensor]:
        self.decode_one_token = wrap_decode_one_token(
            decode_one_token_fn,
            device=self.device,
            warmup_runs=self.warmup_runs if warmup_runs is None else warmup_runs,
        )
        return self.decode_one_token

    @torch.inference_mode()
    def stream_decode_codes(
        self,
        codes_iter: Iterable[torch.Tensor],
        decoder_model: Any = None,
        *,
        first_chunk_tokens: int | None = None,
        chunk_tokens: int | None = None,
        left_context_tokens: int | None = None,
        right_context_tokens: int | None = None,
        overlap_samples: int | None = None,
    ) -> Generator[tuple[np.ndarray, int, dict], None, None]:
        """Incrementally decode VQ code frames `(C,)` or `(C, T)` using StreamingChunker + crossfade."""
        dec = decoder_model or self.decoder_model
        if dec is None:
            raise ValueError("decoder_model is required for stream_decode_codes")
        sr = self._infer_sample_rate(dec)
        overlap = self.overlap_samples if overlap_samples is None else int(overlap_samples)
        chunker = StreamingChunker(
            first_chunk_tokens=first_chunk_tokens or self.first_chunk_tokens,
            chunk_tokens=chunk_tokens or self.chunk_tokens,
            left_context_tokens=self.left_context_tokens if left_context_tokens is None else left_context_tokens,
            right_context_tokens=self.right_context_tokens if right_context_tokens is None else right_context_tokens,
        )

        dec_device = getattr(dec, "device", torch.device("cpu"))
        prev_tail: np.ndarray | None = None
        chunk_index = 0

        def _decode_window(win_frames: list[torch.Tensor], core_slice: slice, is_final: bool):
            nonlocal prev_tail, chunk_index
            codes = torch.stack([f.reshape(-1) for f in win_frames], dim=1).to(dec_device)
            feat_len = torch.tensor([codes.shape[1]], device=codes.device, dtype=torch.long)
            if hasattr(dec, "decode"):
                wav = dec.decode(indices=codes[None], feature_lengths=feat_len)[0].squeeze()
            else:
                wav = dec(codes[None], feat_len)[0].squeeze()
            wav_np = wav.detach().float().cpu().numpy().reshape(-1)

            total_frames = codes.shape[1]
            samples_per_frame = len(wav_np) / max(total_frames, 1)
            start_s = int(round(core_slice.start * samples_per_frame))
            stop_s = len(wav_np) if core_slice.stop >= total_frames else int(round(core_slice.stop * samples_per_frame))
            core_audio = wav_np[start_s:stop_s]

            if overlap > 0 and prev_tail is not None and len(core_audio) > 0:
                eff = min(overlap, len(prev_tail), len(core_audio))
                if eff > 0:
                    core_audio = crossfade_chunks(prev_tail[-eff:], core_audio, eff)
            if overlap > 0 and len(core_audio) > 0 and not is_final:
                keep = min(overlap, len(core_audio))
                prev_tail = core_audio[-keep:].copy()
                emitted = core_audio[:-keep] if keep < len(core_audio) else np.zeros(0, dtype=np.float32)
            else:
                prev_tail = None
                emitted = core_audio

            info = {
                "chunk_index": chunk_index,
                "window_frames": total_frames,
                "core_frames": core_slice.stop - core_slice.start,
                "is_final": is_final,
            }
            chunk_index += 1
            return emitted, sr, info

        for item in codes_iter:
            tensor = torch.as_tensor(item)
            if tensor.ndim == 1:
                frames = [tensor]
            elif tensor.ndim == 2:
                frames = [tensor[:, i] for i in range(tensor.shape[1])]
            else:
                raise ValueError(f"Expected 1D or 2D codec tensor, got shape {tuple(tensor.shape)}")
            for frame in frames:
                for win, core_slice, is_final in chunker.push(frame):
                    emitted, sample_rate, info = _decode_window(win, core_slice, is_final)
                    if len(emitted) > 0:
                        yield emitted, sample_rate, info

        for win, core_slice, is_final in chunker.flush():
            emitted, sample_rate, info = _decode_window(win, core_slice, is_final)
            if len(emitted) > 0 or is_final:
                yield emitted, sample_rate, info


def enable(
    t2s_module: Any = None,
    decode_one_token_fn: Callable[..., torch.Tensor] | None = None,
    device: str | torch.device | None = None,
    warmup_runs: int = 2,
    **adapter_kwargs,
) -> FishFastAdapter:
    """Enable fast_tts StaticStepGraph decoding for Fish Speech.

    Can wrap an explicit `decode_one_token_fn` or patch `t2s_module.init_model`
    before the model is loaded.
    """
    adapter = FishFastAdapter(
        decode_one_token_fn=decode_one_token_fn,
        device=device,
        warmup_runs=warmup_runs,
        **adapter_kwargs,
    )
    if t2s_module is not None and hasattr(t2s_module, "init_model"):
        orig_init = t2s_module.init_model
        if not getattr(orig_init, "_fast_tts_wrapped", False):
            @functools.wraps(orig_init)
            def wrapped_init(checkpoint_path, dev, precision, compile=False):
                model, decode_fn = orig_init(checkpoint_path, dev, precision, compile=False)
                adapter.llama_model = model
                return model, adapter.wrap_decode_one_token(decode_fn)

            wrapped_init._fast_tts_wrapped = True
            t2s_module.init_model = wrapped_init
    return adapter
