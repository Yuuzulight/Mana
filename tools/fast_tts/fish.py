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

        stream = FishAudioStream(dec, chunker=chunker, overlap_samples=overlap)
        for item in codes_iter:
            for audio, info in stream.push(item):
                yield audio, sr, info
        for audio, info in stream.finish():
            yield audio, sr, info


class FishAudioStream:
    """Decode Fish VQ frames in shared windows, preserving the full sample count."""

    def __init__(self, decoder, *, chunker=None, chunk_tokens=64, overlap_samples=256):
        self.decoder = decoder
        self.device = getattr(decoder, "device", torch.device("cpu"))
        self.chunker = chunker or StreamingChunker(12, chunk_tokens, left_context_tokens=12, right_context_tokens=4)
        self.overlap_samples = max(0, overlap_samples)
        self.tail = np.empty(0, dtype=np.float32)
        self.chunk_index = 0

    def push(self, codes):
        codes = torch.as_tensor(codes)
        if codes.ndim == 1:
            frames = (codes,)
        elif codes.ndim == 2:
            frames = codes.unbind(dim=1)
        else:
            raise ValueError(f"Expected a frame or a matrix of Fish VQ codes, got {codes.shape}")
        return self._decode_windows(self.chunker.extend(frames))

    def finish(self):
        yield from self._decode_windows(self.chunker.flush())
        if self.tail.size:
            yield self.tail, self._chunk_info(0, 0, True)
            self.tail = np.empty(0, dtype=np.float32)

    def _chunk_info(self, window_frames, core_frames, is_final):
        info = dict(chunk_index=self.chunk_index, window_frames=window_frames,
                    core_frames=core_frames, is_final=is_final)
        self.chunk_index += 1
        return info

    def _decode_windows(self, windows):
        for frames, core, is_final in windows:
            codes = torch.stack(frames, dim=1).to(self.device)
            length = torch.full((1,), codes.shape[1], device=codes.device, dtype=torch.long)
            with torch.profiler.record_function("fish.vq_decode"):
                if hasattr(self.decoder, "decode"):
                    wav = self.decoder.decode(indices=codes[None], feature_lengths=length)[0]
                else:
                    wav = self.decoder(codes[None], length)[0]
            with torch.profiler.record_function("fish.audio_to_host"):
                wav = wav.detach().float().cpu().numpy().reshape(-1)
            stride = wav.size / len(frames)
            start, stop = round(core.start * stride), round(core.stop * stride)
            # Blend two decodes of the same samples from the left context.
            overlap = min(start, self.tail.size)
            audio = crossfade_chunks(self.tail, wav[start - overlap:stop], overlap)
            keep = min(self.overlap_samples, len(audio)) if not is_final else 0
            self.tail = audio[-keep:].copy() if keep else np.empty(0, dtype=np.float32)
            emitted = audio[:len(audio) - keep]
            if emitted.size or is_final:
                yield emitted, self._chunk_info(len(frames), core.stop - core.start, is_final)


def generate_streaming_audio(generate_long, decode_one_token, stream, emit, *, on_codes=None, **kwargs):
    """Stream one utterance by observing accepted frames outside the compiled step."""
    if kwargs.get("num_samples", 1) != 1:
        raise ValueError("Fish streaming supports one generated sample per stream")
    emitted_frames = 0

    def observe_step(*args, **step):
        nonlocal emitted_frames
        # Fish passes the last accepted frame in x. Its final stop token is
        # consumed by the generation loop and never appears in this input.
        for audio, _ in stream.push(step["x"][0, 1:, 0]):
            emit(audio)
        emitted_frames += 1
        return decode_one_token(*args, **step)

    for result in generate_long(decode_one_token=observe_step, **kwargs):
        if result.action == "sample" and result.codes is not None:
            if emitted_frames > result.codes.shape[1]:
                raise RuntimeError("Fish returned fewer codec frames than its decode loop emitted")
            # A request can stop at its token limit before the last frame
            # has been passed to another decode step.
            for audio, _ in stream.push(result.codes[:, emitted_frames:]):
                emit(audio)
            if on_codes is not None:
                on_codes(result.codes)
    for audio, _ in stream.finish():
        if audio.size:
            emit(audio)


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
