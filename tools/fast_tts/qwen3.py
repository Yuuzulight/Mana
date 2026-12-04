"""#1474: Qwen3-TTS adapter on the universal fast_tts runtime.

Uses shared GraphDecoder (head=None, transformers 5.x StaticCache, padding-aware
attention mask table, 3D M-RoPE position_ids), StaticStepGraph for the
15-codebook predictor loop, CpuSampler (with repetition_penalty + suppress_tokens),
and StreamingChunker for early first-audio streaming, with clean CPU/eager fallback.
"""
from __future__ import annotations

import logging
from pathlib import Path
import time
from typing import Any, Generator

import numpy as np
import torch
import torch.nn.functional as F

from .decoder import GraphDecoder, build_static_cache, ensure_static_cache_initialized
from .graph_cache import StaticStepGraph
from .sampling import CpuSampler
from .streaming import StreamingChunker

logger = logging.getLogger(__name__)


def _infer_device(base_model, device: str | torch.device | None) -> str:
    if device is not None:
        dev = torch.device(device)
        if dev.type == "cuda" and not torch.cuda.is_available():
            return "cpu"
        return str(dev)
    inner = getattr(base_model, "model", base_model)
    try:
        param = next(inner.parameters())
        return str(param.device)
    except Exception:
        return "cuda" if torch.cuda.is_available() else "cpu"


def _infer_dtype(base_model, device: str, dtype: torch.dtype | str | None) -> torch.dtype:
    if dtype is not None:
        return getattr(torch, dtype) if isinstance(dtype, str) else dtype
    inner = getattr(base_model, "model", base_model)
    try:
        return next(inner.parameters()).dtype
    except Exception:
        return torch.bfloat16 if torch.device(device).type == "cuda" else torch.float32


def _infer_sample_rate(base_model) -> int:
    inner = getattr(base_model, "model", base_model)
    st = getattr(inner, "speech_tokenizer", None) or getattr(base_model, "speech_tokenizer", None)
    sr = getattr(st, "sample_rate", None) or getattr(base_model, "sample_rate", None)
    return int(sr) if sr is not None else 24000


def _sample_logits_tensor(
    logits: torch.Tensor,
    *,
    temperature: float,
    top_k: int,
    top_p: float,
    do_sample: bool,
) -> torch.Tensor:
    """Graph-safe tensor sampling inside the 15-step predictor loop (no host sync)."""
    if not do_sample:
        return torch.argmax(logits, dim=-1)
    scaled = logits / max(float(temperature), 1e-5)
    if top_k > 0 and top_k < scaled.size(-1):
        topk_vals, _ = torch.topk(scaled, top_k)
        scaled = torch.where(scaled < topk_vals[..., -1:], torch.full_like(scaled, float("-inf")), scaled)
    if top_p < 1.0:
        sorted_logits, sorted_indices = torch.sort(scaled, descending=True)
        probs = F.softmax(sorted_logits, dim=-1)
        cum_probs = torch.cumsum(probs, dim=-1)
        remove = cum_probs > top_p
        remove[..., 0] = False
        sorted_logits = sorted_logits.masked_fill(remove, float("-inf"))
        scaled = torch.full_like(scaled, float("-inf")).scatter_(-1, sorted_indices, sorted_logits)
    return torch.multinomial(F.softmax(scaled, dim=-1), 1).squeeze(-1)


class _PredictorRunner:
    """Static-buffer predictor loop (codebooks 1..15) backed by StaticStepGraph."""

    def __init__(
        self,
        code_predictor,
        pred_config,
        talker_hidden_size: int,
        device: str = "cuda",
        dtype: torch.dtype = torch.bfloat16,
        do_sample: bool = True,
        top_k: int = 50,
        top_p: float = 1.0,
        temperature: float = 0.9,
    ):
        self.device = device
        self.dtype = dtype
        self.do_sample = do_sample
        self.top_k = top_k
        self.top_p = top_p
        self.temperature = temperature

        self.small_to_mtp = code_predictor.small_to_mtp_projection
        self.pred_model = code_predictor.model
        self.lm_heads = code_predictor.lm_head
        self.codec_embeds = code_predictor.model.codec_embedding
        self.num_codebooks = getattr(pred_config, "num_code_groups", len(self.lm_heads) + 1) - 1
        self.max_seq = 2 + self.num_codebooks

        self.static_cache = build_static_cache(pred_config, max_cache_len=self.max_seq, device=device, dtype=dtype)
        self.prefill_cache_pos = torch.arange(2, device=device, dtype=torch.long)
        self.decode_cache_positions = [
            torch.tensor([2 + i], device=device, dtype=torch.long) for i in range(max(0, self.num_codebooks - 1))
        ]
        self.has_sliding_layers = "sliding_attention" in getattr(self.pred_model.config, "layer_types", [])
        self.prefill_attn = None
        self.decode_attn = None
        self._build_attention_masks()

        self.input_buf = torch.zeros(1, 2, talker_hidden_size, dtype=dtype, device=device)
        self.output_tokens = torch.zeros(self.num_codebooks, dtype=torch.long, device=device)
        self.step_graph = StaticStepGraph(
            self._full_loop,
            static_inputs=[self.input_buf],
            pre_step=self.static_cache.reset,
            warmup_runs=3,
            device=device,
            clone_output=True,
        )

    def _make_attn_mask(self, cache_position: torch.Tensor):
        key_positions = torch.arange(self.max_seq, device=self.device)
        allowed = key_positions.unsqueeze(0) <= cache_position.unsqueeze(1)
        min_value = torch.finfo(self.dtype).min
        mask = torch.where(
            allowed,
            torch.zeros((), dtype=self.dtype, device=self.device),
            torch.full((), min_value, dtype=self.dtype, device=self.device),
        ).unsqueeze(0).unsqueeze(0)
        if hasattr(self.pred_model, "has_sliding_layers") or hasattr(self.pred_model.config, "layer_types"):
            if self.has_sliding_layers:
                window = self.pred_model.config.sliding_window
                in_window = key_positions.unsqueeze(0) > (cache_position.unsqueeze(1) - window)
                sliding = torch.where(
                    allowed & in_window,
                    torch.zeros((), dtype=self.dtype, device=self.device),
                    torch.full((), min_value, dtype=self.dtype, device=self.device),
                ).unsqueeze(0).unsqueeze(0)
                return {"full_attention": mask, "sliding_attention": sliding}
            return {"full_attention": mask}
        return mask

    def _build_attention_masks(self):
        self.prefill_attn = self._make_attn_mask(self.prefill_cache_pos)
        self.decode_attn = [self._make_attn_mask(pos) for pos in self.decode_cache_positions]

    def _full_loop(self, pred_input: torch.Tensor) -> torch.Tensor:
        ensure_static_cache_initialized(self.static_cache, self.pred_model.config, self.device, self.dtype)
        h = self.small_to_mtp(pred_input)
        out = self.pred_model(
            inputs_embeds=h,
            attention_mask=self.prefill_attn,
            past_key_values=self.static_cache,
            cache_position=self.prefill_cache_pos,
            use_cache=True,
        )
        h = out.last_hidden_state
        logits = self.lm_heads[0](h[:, -1:, :])
        tok = _sample_logits_tensor(
            logits[:, 0, :],
            temperature=self.temperature,
            top_k=self.top_k,
            top_p=self.top_p,
            do_sample=self.do_sample,
        )
        self.output_tokens[0] = tok[0]

        for cb_idx in range(1, self.num_codebooks):
            emb = self.codec_embeds[cb_idx - 1](tok.unsqueeze(0))
            emb = self.small_to_mtp(emb)
            out = self.pred_model(
                inputs_embeds=emb,
                attention_mask=self.decode_attn[cb_idx - 1],
                past_key_values=self.static_cache,
                cache_position=self.decode_cache_positions[cb_idx - 1],
                use_cache=True,
            )
            h = out.last_hidden_state
            logits = self.lm_heads[cb_idx](h[:, -1:, :])
            tok = _sample_logits_tensor(
                logits[:, 0, :],
                temperature=self.temperature,
                top_k=self.top_k,
                top_p=self.top_p,
                do_sample=self.do_sample,
            )
            self.output_tokens[cb_idx] = tok[0]

        return self.output_tokens

    def capture(self) -> bool:
        return self.step_graph.capture(self.input_buf)

    @torch.inference_mode()
    def run(self, pred_input: torch.Tensor) -> torch.Tensor:
        return self.step_graph.run(pred_input.to(self.device, self.dtype))


class Qwen3FastAdapter:
    """Universal fast_tts adapter for Qwen3-TTS (0.6B / 1.7B Base)."""

    def __init__(
        self,
        base_model,
        max_seq_len: int = 1024,
        dtype: torch.dtype | str | None = None,
        device: str | torch.device | None = None,
        seed: int | None = None,
        first_chunk_tokens: int = 8,
        chunk_tokens: int = 12,
        left_context_tokens: int = 25,
    ):
        self.model = base_model
        self.device = _infer_device(base_model, device)
        self.dtype = _infer_dtype(base_model, self.device, dtype)
        self.max_seq_len = int(max_seq_len)
        self.seed = seed
        self.sample_rate = _infer_sample_rate(base_model)
        self.first_chunk_tokens = int(first_chunk_tokens)
        self.chunk_tokens = int(chunk_tokens)
        self.left_context_tokens = int(left_context_tokens)
        self._voice_prompt_cache: dict[tuple, tuple] = {}
        self._warmed_up = False

        inner = getattr(base_model, "model", base_model)
        talker = inner.talker
        talker_config = getattr(getattr(inner, "config", None), "talker_config", None) or talker.model.config
        self.talker_config = talker_config

        self.talker_decoder = GraphDecoder(
            talker.model,
            head=None,
            embed=None,
            max_cache_len=self.max_seq_len,
            dtype=self.dtype,
            device=self.device,
            use_attention_mask=True,
            position_ids_dim=3 if hasattr(talker, "get_rope_index") else None,
        )

        predictor = talker.code_predictor
        pred_config = predictor.model.config
        self.predictor_graph = _PredictorRunner(
            predictor,
            pred_config,
            talker_hidden_size=talker_config.hidden_size,
            device=self.device,
            dtype=self.dtype,
        )

    @property
    def speech_tokenizer(self):
        inner = getattr(self.model, "model", self.model)
        st = getattr(inner, "speech_tokenizer", None)
        if st is None:
            raise AttributeError("Underlying model does not expose speech_tokenizer")
        return st

    def warmup(self, prefill_len: int = 100) -> None:
        """Warm up predictor and talker CUDA graphs (no-op on CPU)."""
        if self._warmed_up:
            return
        if torch.device(self.device).type == "cuda" and torch.cuda.is_available():
            self.predictor_graph.capture()
            self.talker_decoder.build_attention_masks()
            dummy = torch.zeros(1, 1, self.talker_config.hidden_size, dtype=self.dtype, device=self.device)
            pos = min(prefill_len, max(0, self.max_seq_len - 2))
            self.talker_decoder.step_embed(dummy, pos)
            self.talker_decoder.cache.reset()
        self._warmed_up = True

    def _load_ref_audio(self, ref_audio: str | Path, silence_secs: float = 0.5):
        import soundfile as sf

        audio, sr = sf.read(str(ref_audio), dtype="float32", always_2d=False)
        if getattr(audio, "ndim", 1) > 1:
            audio = audio.mean(axis=1)
        if silence_secs > 0:
            audio = np.concatenate([audio, np.zeros(int(silence_secs * sr), dtype=np.float32)])
        return audio, sr

    def _resolve_voice_clone_prompt(
        self,
        input_ids,
        ref_audio: str | Path | None,
        ref_text: str,
        xvec_only: bool,
        append_silence: bool,
        voice_clone_prompt: dict[str, Any] | list[Any] | None,
    ):
        if voice_clone_prompt is not None:
            if isinstance(voice_clone_prompt, list):
                vcp = self.model._prompt_items_to_voice_clone_prompt(voice_clone_prompt)
                ref_ids = [
                    self.model._tokenize_texts([self.model._build_ref_text(item.ref_text or ref_text)])[0]
                    if item.icl_mode
                    else None
                    for item in voice_clone_prompt
                ]
                return vcp, ref_ids, any(vcp["icl_mode"])
            vcp = dict(voice_clone_prompt)
            using_icl = any(vcp.get("icl_mode", [False]))
            if using_icl:
                rt = self.model._tokenize_texts([self.model._build_ref_text(ref_text)])[0]
                ref_ids = [rt if m else None for m in vcp["icl_mode"]]
            else:
                ref_ids = [None] * len(input_ids)
            return vcp, ref_ids, using_icl

        if ref_audio is None:
            raise ValueError("ref_audio is required when voice_clone_prompt is not provided")

        cache_key = (str(ref_audio), ref_text, bool(xvec_only), bool(append_silence))
        if cache_key in self._voice_prompt_cache:
            vcp, ref_ids = self._voice_prompt_cache[cache_key]
            return vcp, ref_ids, not xvec_only

        if xvec_only:
            items = self.model.create_voice_clone_prompt(
                ref_audio=str(ref_audio),
                ref_text="",
                x_vector_only_mode=True,
            )
            vcp = {
                "ref_code": [None],
                "ref_spk_embedding": [items[0].ref_spk_embedding],
                "x_vector_only_mode": [True],
                "icl_mode": [False],
            }
            ref_ids = [None] * len(input_ids)
        else:
            ref_input = self._load_ref_audio(ref_audio, silence_secs=0.5 if append_silence else 0.0)
            items = self.model.create_voice_clone_prompt(ref_audio=ref_input, ref_text=ref_text)
            vcp = self.model._prompt_items_to_voice_clone_prompt(items)
            rt = items[0].ref_text
            ref_ids = [self.model._tokenize_texts([self.model._build_ref_text(rt)])[0] if rt else None]

        self._voice_prompt_cache[cache_key] = (vcp, ref_ids)
        return vcp, ref_ids, not xvec_only

    def _build_talker_inputs(
        self,
        m,
        input_ids,
        ref_ids,
        voice_clone_prompt,
        languages,
        non_streaming_mode: bool,
        instruct_ids=None,
    ):
        talker_input_embeds = [[] for _ in range(len(input_ids))]
        voice_clone_spk_embeds = m.generate_speaker_prompt(voice_clone_prompt) if voice_clone_prompt is not None else None
        if instruct_ids is not None:
            for index, instruct_id in enumerate(instruct_ids):
                if instruct_id is not None:
                    talker_input_embeds[index].append(
                        m.talker.text_projection(m.talker.get_text_embeddings()(instruct_id))
                    )

        trailing_text_hiddens = []
        tts_pad_embed = None
        for index, (input_id, language) in enumerate(zip(input_ids, languages)):
            if voice_clone_spk_embeds is not None and (
                voice_clone_prompt["x_vector_only_mode"][index] or voice_clone_prompt["icl_mode"][index]
            ):
                speaker_embed = voice_clone_spk_embeds[index]
            else:
                speaker_embed = None

            lang_key = (language or "auto").lower()
            language_id = None if lang_key == "auto" else m.config.talker_config.codec_language_id[lang_key]

            tts_bos_embed, tts_eos_embed, tts_pad_embed = m.talker.text_projection(
                m.talker.get_text_embeddings()(
                    torch.tensor(
                        [[m.config.tts_bos_token_id, m.config.tts_eos_token_id, m.config.tts_pad_token_id]],
                        device=m.talker.device,
                        dtype=input_id.dtype,
                    )
                )
            ).chunk(3, dim=1)

            if language_id is None:
                codec_prefill_list = [[
                    m.config.talker_config.codec_nothink_id,
                    m.config.talker_config.codec_think_bos_id,
                    m.config.talker_config.codec_think_eos_id,
                ]]
            else:
                codec_prefill_list = [[
                    m.config.talker_config.codec_think_id,
                    m.config.talker_config.codec_think_bos_id,
                    language_id,
                    m.config.talker_config.codec_think_eos_id,
                ]]

            c0 = m.talker.get_input_embeddings()(
                torch.tensor(codec_prefill_list, device=m.talker.device, dtype=input_id.dtype)
            )
            c1 = m.talker.get_input_embeddings()(
                torch.tensor(
                    [[m.config.talker_config.codec_pad_id, m.config.talker_config.codec_bos_id]],
                    device=m.talker.device,
                    dtype=input_id.dtype,
                )
            )
            codec_emb = torch.cat([c0, speaker_embed.view(1, 1, -1), c1], dim=1) if speaker_embed is not None else torch.cat([c0, c1], dim=1)

            role_emb = m.talker.text_projection(m.talker.get_text_embeddings()(input_id[:, :3]))
            prefix_emb = torch.cat(
                (tts_pad_embed.expand(-1, codec_emb.shape[1] - 2, -1), tts_bos_embed), dim=1
            ) + codec_emb[:, :-1]
            talker_input_embed = torch.cat((role_emb, prefix_emb), dim=1)

            if voice_clone_prompt is not None and voice_clone_prompt["ref_code"] is not None and voice_clone_prompt["icl_mode"][index]:
                icl_input_embed, trailing_text_hidden = m.generate_icl_prompt(
                    text_id=input_id[:, 3:-5],
                    ref_id=ref_ids[index][:, 3:-2],
                    ref_code=voice_clone_prompt["ref_code"][index].to(m.talker.device),
                    tts_pad_embed=tts_pad_embed,
                    tts_eos_embed=tts_eos_embed,
                    non_streaming_mode=non_streaming_mode,
                )
                talker_input_embed = torch.cat([talker_input_embed, icl_input_embed], dim=1)
            else:
                talker_input_embed = torch.cat(
                    [
                        talker_input_embed,
                        m.talker.text_projection(m.talker.get_text_embeddings()(input_id[:, 3:4])) + codec_emb[:, -1:],
                    ],
                    dim=1,
                )
                if non_streaming_mode:
                    talker_input_embed = talker_input_embed[:, :-1]
                    talker_input_embed = torch.cat(
                        [
                            talker_input_embed,
                            torch.cat(
                                (m.talker.text_projection(m.talker.get_text_embeddings()(input_id[:, 3:-5])), tts_eos_embed),
                                dim=1,
                            )
                            + m.talker.get_input_embeddings()(
                                torch.tensor(
                                    [[m.config.talker_config.codec_pad_id] * (input_id[:, 3:-5].shape[1] + 1)],
                                    device=m.talker.device,
                                    dtype=input_id.dtype,
                                )
                            ),
                            tts_pad_embed
                            + m.talker.get_input_embeddings()(
                                torch.tensor(
                                    [[m.config.talker_config.codec_bos_id]],
                                    device=m.talker.device,
                                    dtype=input_id.dtype,
                                )
                            ),
                        ],
                        dim=1,
                    )
                    trailing_text_hidden = tts_pad_embed
                else:
                    trailing_text_hidden = torch.cat(
                        (m.talker.text_projection(m.talker.get_text_embeddings()(input_id[:, 4:-5])), tts_eos_embed),
                        dim=1,
                    )

            talker_input_embeds[index].append(talker_input_embed)
            trailing_text_hiddens.append(trailing_text_hidden)

        for index, item_list in enumerate(talker_input_embeds):
            talker_input_embeds[index] = torch.cat([item for item in item_list if item is not None], dim=1)

        original_lengths = torch.tensor([t.shape[1] for t in talker_input_embeds])
        seqs_rev = [t.squeeze(0).flip(dims=[0]) for t in talker_input_embeds]
        talker_input_embeds = torch.nn.utils.rnn.pad_sequence(seqs_rev, batch_first=True, padding_value=0.0).flip(dims=[1])
        batch_size, max_len = talker_input_embeds.shape[0], talker_input_embeds.shape[1]
        indices = torch.arange(max_len).expand(batch_size, -1)
        num_pads = max_len - original_lengths
        talker_attention_mask = (indices >= num_pads.unsqueeze(1)).long().to(talker_input_embeds.device)

        pad_vec = tts_pad_embed.squeeze()
        seqs_pad = [t.squeeze(0) for t in trailing_text_hiddens]
        orig_t_lens = [s.shape[0] for s in seqs_pad]
        padded_hiddens = torch.nn.utils.rnn.pad_sequence(seqs_pad, batch_first=True, padding_value=0.0)
        arange_t = torch.arange(max(orig_t_lens), device=padded_hiddens.device).expand(len(orig_t_lens), -1)
        lens_t = torch.tensor(orig_t_lens, device=padded_hiddens.device).unsqueeze(1)
        padded_hiddens[arange_t >= lens_t] = pad_vec
        return talker_input_embeds, talker_attention_mask, padded_hiddens, tts_pad_embed

    def _prepare_generation(
        self,
        text: str,
        language: str = "auto",
        ref_audio: str | Path | None = None,
        ref_text: str = "",
        xvec_only: bool = False,
        non_streaming_mode: bool = False,
        append_silence: bool = True,
        voice_clone_prompt: dict[str, Any] | list[Any] | None = None,
        instruct: str | None = None,
    ):
        if hasattr(self.model, "_prepare_generation"):
            return self.model._prepare_generation(
                text=text,
                ref_audio=ref_audio,
                ref_text=ref_text,
                language=language,
                xvec_only=xvec_only,
                non_streaming_mode=non_streaming_mode,
                append_silence=append_silence,
                voice_clone_prompt=voice_clone_prompt,
                instruct=instruct,
            )

        input_ids = self.model._tokenize_texts([self.model._build_assistant_text(text)])
        instruct_ids = (
            [self.model._tokenize_texts([self.model._build_instruct_text(instruct)])[0]] if instruct else [None]
        )
        vcp, ref_ids, using_icl = self._resolve_voice_clone_prompt(
            input_ids=input_ids,
            ref_audio=ref_audio,
            ref_text=ref_text,
            xvec_only=xvec_only,
            append_silence=append_silence,
            voice_clone_prompt=voice_clone_prompt,
        )
        m = self.model.model
        tie, tam, tth, tpe = self._build_talker_inputs(
            m=m,
            input_ids=input_ids,
            ref_ids=ref_ids,
            voice_clone_prompt=vcp,
            languages=[language if language is not None else "Auto"],
            non_streaming_mode=non_streaming_mode,
            instruct_ids=instruct_ids,
        )
        if not self._warmed_up:
            self.warmup(tie.shape[1])
        talker = m.talker
        config = m.config.talker_config
        talker.rope_deltas = None
        ref_codes = vcp["ref_code"][0] if (using_icl and vcp.get("ref_code") and vcp["ref_code"][0] is not None) else None
        return m, talker, config, tie, tam, tth, tpe, ref_codes

    @torch.inference_mode()
    def _generate_codec_chunks(
        self,
        talker,
        talker_input_embeds: torch.Tensor,
        attention_mask: torch.Tensor,
        trailing_text_hiddens: torch.Tensor,
        tts_pad_embed: torch.Tensor,
        config,
        *,
        max_new_tokens: int = 2048,
        min_new_tokens: int = 2,
        temperature: float = 0.9,
        top_k: int = 50,
        top_p: float = 1.0,
        do_sample: bool = True,
        repetition_penalty: float = 1.05,
        first_chunk_tokens: int | None = None,
        chunk_tokens: int | None = None,
    ) -> Generator[tuple[torch.Tensor, slice, bool, dict], None, None]:
        eos_id = config.codec_eos_token_id
        vocab_size = config.vocab_size
        suppress_start = max(0, vocab_size - 1024)
        suppress_tokens = [i for i in range(suppress_start, vocab_size) if i != eos_id]
        sampler = CpuSampler(
            top_k=top_k,
            top_p=top_p,
            temperature=temperature,
            eos=eos_id,
            seed=self.seed,
            repetition_penalty=repetition_penalty,
            suppress_tokens=suppress_tokens,
            do_sample=do_sample,
        )

        t0 = time.perf_counter()
        out = talker.forward(
            inputs_embeds=talker_input_embeds.to(self.device, self.dtype),
            attention_mask=attention_mask.to(self.device) if attention_mask is not None else None,
            use_cache=True,
            output_hidden_states=True,
            return_dict=True,
            trailing_text_hidden=trailing_text_hiddens.to(self.device, self.dtype),
            tts_pad_embed=tts_pad_embed.to(self.device, self.dtype),
            generation_step=None,
            past_hidden=None,
            past_key_values=None,
        )
        talker_past_kv = out.past_key_values
        past_hidden = out.past_hidden
        gen_step = out.generation_step
        prefill_probs = self.talker_decoder._host(out.logits[:, -1, :].float().softmax(dim=-1)[0])
        token = sampler(prefill_probs, decoded=[], mask_eos=min_new_tokens > 0)

        prefill_len = self.talker_decoder.prefill_kv(talker_past_kv)
        self.talker_decoder.set_generation_state(attention_mask, getattr(talker, "rope_deltas", None))
        prefill_ms = (time.perf_counter() - t0) * 1000.0

        predictor = talker.code_predictor
        talker_codec_embed = talker.get_input_embeddings()
        talker_codec_head = talker.codec_head
        predictor_codec_embeds = predictor.get_input_embeddings()
        num_code_groups = getattr(config, "num_code_groups", self.predictor_graph.num_codebooks + 1)

        chunker = StreamingChunker(
            first_chunk_tokens=first_chunk_tokens or self.first_chunk_tokens,
            chunk_tokens=chunk_tokens or self.chunk_tokens,
            left_context_tokens=0,
            right_context_tokens=0,
        )
        all_first_tokens: list[int] = []
        chunk_index = 0
        chunk_start = time.perf_counter()

        for step_idx in range(max_new_tokens):
            if token == eos_id:
                break

            tok_tensor = torch.tensor([[token]], device=self.device, dtype=torch.long)
            last_id_hidden = talker_codec_embed(tok_tensor)
            pred_input = torch.cat((past_hidden.to(self.device, self.dtype), last_id_hidden), dim=1)
            codebook_token_ids = self.predictor_graph.run(pred_input)
            frame = torch.cat([torch.tensor([token], device=self.device, dtype=torch.long), codebook_token_ids])
            all_first_tokens.append(token)

            for win, core_slice, is_final in chunker.push(frame):
                decode_ms = (time.perf_counter() - chunk_start) * 1000.0
                yield torch.stack(win), core_slice, is_final, {
                    "chunk_index": chunk_index,
                    "prefill_ms": prefill_ms if chunk_index == 0 else 0.0,
                    "decode_ms": decode_ms,
                    "is_final": is_final,
                }
                chunk_index += 1
                chunk_start = time.perf_counter()

            codec_hiddens = [last_id_hidden]
            for i in range(num_code_groups - 1):
                codec_hiddens.append(predictor_codec_embeds[i](codebook_token_ids[i].view(1, 1)))
            inputs_embeds = torch.cat(codec_hiddens, dim=1).sum(dim=1, keepdim=True)
            if gen_step < trailing_text_hiddens.shape[1]:
                inputs_embeds = inputs_embeds + trailing_text_hiddens[:, gen_step].unsqueeze(1).to(self.device, self.dtype)
            else:
                inputs_embeds = inputs_embeds + tts_pad_embed.to(self.device, self.dtype)

            current_pos = prefill_len + step_idx
            if current_pos >= self.max_seq_len - 1:
                break

            hidden_states = self.talker_decoder.step_embed(inputs_embeds, position=current_pos)
            logits = talker_codec_head(hidden_states[:, -1, :])
            probs = self.talker_decoder._host(logits.float().softmax(dim=-1)[0])
            token = sampler(probs, decoded=all_first_tokens, mask_eos=len(all_first_tokens) < min_new_tokens)
            past_hidden = hidden_states[:, -1:, :].clone()
            gen_step += 1

        for win, core_slice, is_final in chunker.flush():
            decode_ms = (time.perf_counter() - chunk_start) * 1000.0
            yield torch.stack(win), core_slice, is_final, {
                "chunk_index": chunk_index,
                "prefill_ms": prefill_ms if chunk_index == 0 else 0.0,
                "decode_ms": decode_ms,
                "is_final": is_final,
            }
            chunk_index += 1
            chunk_start = time.perf_counter()

    def _decode_to_numpy(self, speech_tokenizer, codes_2d: torch.Tensor):
        audio_list, sr = speech_tokenizer.decode({"audio_codes": codes_2d.unsqueeze(0)})
        audio = audio_list[0]
        if hasattr(audio, "cpu"):
            audio = audio.detach().float().cpu().numpy()
        return np.asarray(audio, dtype=np.float32).reshape(-1), int(sr)

    @torch.inference_mode()
    def stream_voice_clone(
        self,
        text: str,
        language: str = "auto",
        ref_audio: str | Path | None = None,
        ref_text: str = "",
        max_new_tokens: int = 2048,
        min_new_tokens: int = 2,
        temperature: float = 0.9,
        top_k: int = 50,
        top_p: float = 1.0,
        do_sample: bool = True,
        repetition_penalty: float = 1.05,
        chunk_size: int = 12,
        xvec_only: bool = False,
        non_streaming_mode: bool = False,
        append_silence: bool = True,
        voice_clone_prompt: dict[str, Any] | list[Any] | None = None,
        instruct: str | None = None,
    ) -> Generator[tuple[np.ndarray, int, dict], None, None]:
        """Stream voice-cloned speech audio chunks `(audio_np, sample_rate, timing)`."""
        m, talker, config, tie, tam, tth, tpe, ref_codes = self._prepare_generation(
            text=text,
            language=language,
            ref_audio=ref_audio,
            ref_text=ref_text,
            xvec_only=xvec_only,
            non_streaming_mode=non_streaming_mode,
            append_silence=append_silence,
            voice_clone_prompt=voice_clone_prompt,
            instruct=instruct,
        )
        speech_tokenizer = m.speech_tokenizer
        all_chunks: list[torch.Tensor] = []
        samples_per_frame = None
        prev_gen_len = 0
        min_cal_frames = max(self.left_context_tokens, chunk_size)

        for codec_chunk, _core_slice, _is_final, timing in self._generate_codec_chunks(
            talker,
            tie,
            tam,
            tth,
            tpe,
            config,
            max_new_tokens=max_new_tokens,
            min_new_tokens=min_new_tokens,
            temperature=temperature,
            top_k=top_k,
            top_p=top_p,
            do_sample=do_sample,
            repetition_penalty=repetition_penalty,
            first_chunk_tokens=min(self.first_chunk_tokens, chunk_size),
            chunk_tokens=chunk_size,
        ):
            all_chunks.append(codec_chunk)
            all_flat = torch.cat(all_chunks, dim=0)
            n_new = codec_chunk.shape[0]
            n_total = all_flat.shape[0]

            if samples_per_frame is None:
                codes_in = torch.cat([ref_codes.to(all_flat.device), all_flat], dim=0) if ref_codes is not None else all_flat
                audio, sr = self._decode_to_numpy(speech_tokenizer, codes_in)
                if ref_codes is not None:
                    ref_cut = int(ref_codes.shape[0] / max(codes_in.shape[0], 1) * len(audio))
                    gen_audio = audio[ref_cut:]
                else:
                    gen_audio = audio
                new_audio = gen_audio[prev_gen_len:]
                prev_gen_len = len(gen_audio)
                if n_total >= min_cal_frames and len(gen_audio) > 0:
                    samples_per_frame = len(gen_audio) / n_total
            else:
                ctx_start = max(0, n_total - n_new - self.left_context_tokens)
                window = all_flat[ctx_start:]
                n_ctx = window.shape[0] - n_new
                audio, sr = self._decode_to_numpy(speech_tokenizer, window)
                ctx_samples = int(round(n_ctx * samples_per_frame)) if n_ctx > 0 else 0
                new_audio = audio[ctx_samples:]

            timing["chunk_steps"] = n_new
            timing["total_steps_so_far"] = n_total
            yield new_audio, sr, timing

    generate_voice_clone_streaming = stream_voice_clone

    @torch.inference_mode()
    def generate_voice_clone(
        self,
        text: str,
        language: str = "auto",
        ref_audio: str | Path | None = None,
        ref_text: str = "",
        max_new_tokens: int = 2048,
        min_new_tokens: int = 2,
        temperature: float = 0.9,
        top_k: int = 50,
        top_p: float = 1.0,
        do_sample: bool = True,
        repetition_penalty: float = 1.05,
        xvec_only: bool = False,
        non_streaming_mode: bool = False,
        append_silence: bool = True,
        voice_clone_prompt: dict[str, Any] | list[Any] | None = None,
        instruct: str | None = None,
    ) -> tuple[list[np.ndarray], int]:
        """Drop-in non-streaming voice clone matching Qwen3TTSModel / FasterQwen3TTS."""
        m, talker, config, tie, tam, tth, tpe, ref_codes = self._prepare_generation(
            text=text,
            language=language,
            ref_audio=ref_audio,
            ref_text=ref_text,
            xvec_only=xvec_only,
            non_streaming_mode=non_streaming_mode,
            append_silence=append_silence,
            voice_clone_prompt=voice_clone_prompt,
            instruct=instruct,
        )
        chunks = [
            chunk
            for chunk, _, _, _ in self._generate_codec_chunks(
                talker,
                tie,
                tam,
                tth,
                tpe,
                config,
                max_new_tokens=max_new_tokens,
                min_new_tokens=min_new_tokens,
                temperature=temperature,
                top_k=top_k,
                top_p=top_p,
                do_sample=do_sample,
                repetition_penalty=repetition_penalty,
                first_chunk_tokens=max_new_tokens,
                chunk_tokens=max_new_tokens,
            )
        ]
        if not chunks:
            return [np.zeros(1, dtype=np.float32)], self.sample_rate
        codec_ids = torch.cat(chunks, dim=0)
        codes_for_decode = torch.cat([ref_codes.to(codec_ids.device), codec_ids], dim=0) if ref_codes is not None else codec_ids
        audio, sr = self._decode_to_numpy(m.speech_tokenizer, codes_for_decode)
        if ref_codes is not None:
            cut = int(ref_codes.shape[0] / max(codes_for_decode.shape[0], 1) * len(audio))
            audio = audio[cut:]
        return [audio], sr


def enable(tts_model, max_seq_len: int = 1024, dtype: torch.dtype | str | None = None, device: str | None = None, **kwargs) -> Qwen3FastAdapter:
    """Wrap a Qwen3TTSModel (or compatible mock) with fast_tts CUDA-graphed decoding."""
    return Qwen3FastAdapter(tts_model, max_seq_len=max_seq_len, dtype=dtype, device=device, **kwargs)
