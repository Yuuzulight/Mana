"""Self-check for tools/fast_tts (#1454, #1474).

All core, adapter, registry, and benchmark checks run on CPU without touching CUDA
(`CUDA_VISIBLE_DEVICES=""`). Live CUDA-graph parity checks run automatically when
CUDA is available and are skipped cleanly otherwise.

Run with either CosyVoice (Python 3.10) or Qwen3-TTS (Python 3.12):
    $env:CUDA_VISIBLE_DEVICES = ""
    tools/cosyvoice/env/python.exe tools/test_fast_tts.py
    tools/qwen3-tts/.venv/Scripts/python.exe tools/test_fast_tts.py
"""

import json
import os
import sys
import tempfile
import types

sys.path.insert(0, os.path.dirname(__file__))

import numpy as np  # noqa: E402

from fast_tts.registry import PROVIDER_DEFAULTS, resolve_backend  # noqa: E402
from fast_tts.sampling import CpuSampler  # noqa: E402
from fast_tts.streaming import (  # noqa: E402
    StreamingChunker,
    align_chunk_prefix,
    bounded_sleep,
    crossfade_chunks,
)


def upstream_nucleus(p, top_p=0.8, top_k=25):
    # CosyVoice's nucleus_sampling loop (cosyvoice/utils/common.py), the candidate set it chooses from.
    order = np.argsort(-p, kind="stable")
    kept, cum = [], 0.0
    for i in order:
        if cum < top_p and len(kept) < top_k:
            cum += p[i]
            kept.append(int(i))
        else:
            break
    return kept


def check_sampler_matches_upstream():
    rng = np.random.default_rng(0)
    s = CpuSampler(top_k=25, top_p=0.8, eos=7)
    for trial in range(300):
        logits = rng.normal(scale=rng.uniform(0.5, 6), size=300)
        p = np.exp(logits) / np.exp(logits).sum()
        cand, _, _ = s.candidates(p)
        assert list(cand) == upstream_nucleus(p), trial
        masked = p.copy(); masked[7] = 0; masked /= masked.sum()
        cand, _, _ = s.candidates(p, mask_eos=True)
        assert list(cand) == upstream_nucleus(masked) and 7 not in cand, trial


def check_repetition_fallback():
    s = CpuSampler(top_k=1, top_p=0.8, win_size=10, tau_r=0.1, seed=1)
    p = np.full(50, 0.001); p[3] = 1.0; p /= p.sum()
    assert s(p, decoded=[]) == 3                          # top-1 is token 3
    assert all(s(p, decoded=[3]) != 3 for _ in range(50))  # a repeat in the window: sampled from the rest


def check_sampler_extensions():
    p = np.array([0.1, 0.6, 0.25, 0.05], dtype=np.float64)

    # Greedy mode + mask_eos + suppress_tokens
    greedy = CpuSampler(eos=1, suppress_tokens=[2], do_sample=False)
    assert greedy(p, mask_eos=False) == 1
    assert greedy(p, mask_eos=True) == 0  # token 1 masked as EOS, token 2 suppressed

    # Repetition penalty over full history vs recent window
    pen = CpuSampler(repetition_penalty=10.0, do_sample=False)
    assert pen(p, decoded=[1]) == 2  # token 1 penalized from 0.6 -> 0.06, so token 2 (0.25) wins
    win_pen = CpuSampler(repetition_penalty=10.0, repetition_window=2, do_sample=False)
    assert win_pen(p, decoded=[1, 0, 3]) == 1  # token 1 fell outside last-2 window
    assert win_pen(p, decoded=[0, 1, 3]) == 2  # token 1 inside last-2 window

    # Degenerate all-masked fallback stays valid and sums to 1
    deg = CpuSampler(eos=0, suppress_tokens=[1, 2, 3], do_sample=True, seed=0)
    _, _, prepared = deg.candidates(np.array([1.0, 0.0, 0.0, 0.0]), mask_eos=True)
    assert np.isclose(prepared.sum(), 1.0)
    print("sampler extensions: greedy, suppress_tokens, repetition_penalty ok")


def check_streaming_helpers():
    chunker = StreamingChunker(first_chunk_tokens=4, chunk_tokens=6, left_context_tokens=2, right_context_tokens=1)
    tokens = list(range(15))
    emitted = []
    for tok in tokens:
        emitted.extend(chunker.push(tok))
    emitted.extend(chunker.flush())

    reconstructed = []
    for win, core_slice, is_final in emitted:
        reconstructed.extend(win[core_slice])
    assert reconstructed == tokens
    assert emitted[-1][2] is True
    assert all(not item[2] for item in emitted[:-1])
    assert emitted[0][0][emitted[0][1]] == [0, 1, 2, 3]
    assert len(emitted[0][0]) == 4 + 1  # first_chunk + right_context
    assert len(emitted[1][0]) == 2 + 6 + 1  # left + chunk + right

    # iter_chunks on NumPy array
    arr = np.arange(15)
    arr_chunks = list(chunker.iter_chunks(arr))
    assert np.array_equal(np.concatenate([w[s] for w, s, _ in arr_chunks]), arr)

    # align_chunk_prefix on NumPy
    tok_np = np.arange(28).reshape(1, -1)
    feat_np = np.zeros((1, 56, 8), dtype=np.float32)
    a_tok, a_feat = align_chunk_prefix(tok_np, feat_np, hop=10, feature_ratio=2)
    assert a_tok.shape == (1, 20) and a_feat.shape == (1, 40, 8)
    assert int(a_tok[0, 0]) == 8

    # crossfade_chunks preserves constant signal and expected length
    a = np.ones(100, dtype=np.float32)
    b = np.ones(120, dtype=np.float32)
    blended = crossfade_chunks(a, b, overlap_samples=20)
    assert len(blended) == 200 and np.allclose(blended, 1.0, atol=1e-6)
    ramp = crossfade_chunks(np.zeros(10, dtype=np.float32), np.ones(10, dtype=np.float32), overlap_samples=10)
    assert len(ramp) == 10 and ramp[0] == 0.0 and ramp[-1] > 0.8

    bounded_sleep(10.0, max_sleep=0.001)
    print("streaming helpers: chunker, align_chunk_prefix, crossfade_chunks, bounded_sleep ok")


def check_prompt_alignment():
    try:
        import torch
    except ImportError:
        print("prompt: skipped (no torch)")
        return
    from fast_tts.cosyvoice import align_prompt
    tok, feat = torch.arange(228).reshape(1, -1), torch.zeros(1, 456, 80)
    out = align_prompt({"flow_prompt_speech_token": tok, "prompt_speech_feat": feat, "text": "kept"}, 25)
    assert out["flow_prompt_speech_token"].shape[1] == 225 and out["prompt_speech_feat"].shape[1] == 450
    assert out["flow_prompt_speech_token"][0, 0].item() == 3 and out["text"] == "kept"   # cut from the start
    whole = {"flow_prompt_speech_token": tok[:, :200], "prompt_speech_feat": feat[:, :400]}
    assert align_prompt(whole, 25) is whole                                              # already whole chunks
    short = {"flow_prompt_speech_token": tok[:, :20], "prompt_speech_feat": feat[:, :40]}
    assert align_prompt(short, 25) is short                                              # under one chunk
    odd = {"flow_prompt_speech_token": tok, "prompt_speech_feat": feat[:, :455]}
    assert align_prompt(odd, 25) is odd                                                  # frames don't line up
    assert align_prompt({"text": "x"}, 25) == {"text": "x"}
    print("prompt: trimmed to whole chunks from its start")


def check_graph_cache_and_static_step_cpu_fallback():
    import torch
    from fast_tts.graph_cache import CudaGraphCache, StaticStepGraph

    calls = []

    def add_fn(x, y, scale=1.0):
        calls.append((tuple(x.shape), scale))
        return (x + y) * scale

    cache = CudaGraphCache(add_fn, max_graphs=2)
    x = torch.ones(2, 3)
    y = torch.full((2, 3), 2.0)
    out = cache(x, y, scale=2.0)
    assert torch.allclose(out, torch.full((2, 3), 6.0))
    assert len(cache.graphs) == 0 and len(calls) == 1

    # StaticStepGraph CPU fallback with static_inputs and pre_step
    pre_count = [0]

    def pre():
        pre_count[0] += 1

    buf = torch.zeros(1, 4)
    step = StaticStepGraph(lambda z: z + 3.0, static_inputs=[buf], pre_step=pre, device="cpu")
    res = step.run(torch.ones(1, 4))
    assert torch.allclose(res, torch.full((1, 4), 4.0))
    assert pre_count[0] == 1 and step.eager_fallback is True and not step.captured

    # StaticStepGraph without static_inputs
    step2 = StaticStepGraph(lambda a, b=1.0: a * b, device="cpu")
    assert torch.allclose(step2.run(torch.ones(2), b=5.0), torch.full((2,), 5.0))
    print("graph_cache: CPU eager fallback ok")


def check_decoder_cpu_eager_modes():
    import torch
    from transformers import Qwen2Config, Qwen2Model
    from fast_tts.decoder import GraphDecoder, generate

    torch.manual_seed(0)
    cfg = Qwen2Config(
        hidden_size=32,
        intermediate_size=64,
        num_hidden_layers=2,
        num_attention_heads=4,
        num_key_value_heads=2,
        vocab_size=20,
        max_position_embeddings=64,
    )
    backbone = Qwen2Model(cfg).float().eval()
    head = torch.nn.Linear(32, 20, bias=False).float()
    embed = torch.nn.Embedding(20, 32).float()

    # Mode 1: head=None, embed=None via step_embed
    dec_hidden = GraphDecoder(backbone, head=None, embed=None, max_cache_len=64, dtype=torch.float32, device="cpu")
    prompt = torch.randn(1, 4, 32)
    h0, pos = dec_hidden.prefill(prompt)
    assert pos == 4 and h0.shape == (1, 4, 32)
    next_emb = embed.weight[5].reshape(1, 1, -1)
    h1 = dec_hidden.step_embed(next_emb, pos)
    with torch.inference_mode():
        plain = backbone(inputs_embeds=torch.cat([prompt, next_emb], dim=1)).last_hidden_state[:, -1:]
    assert torch.allclose(h1, plain, atol=1e-5)

    # Mode 2: head + embed + generate()
    dec = GraphDecoder(backbone, head=head, embed=embed, max_cache_len=64, dtype=torch.float32, device="cpu")
    sampler = CpuSampler(top_k=5, top_p=0.9, eos=19, seed=42)
    tokens = list(generate(dec, sampler, prompt, max_len=4, stop_ids={19}, min_len=2))
    assert 1 <= len(tokens) <= 4
    print("decoder CPU: head=None/step_embed and generate() match plain forward")


def check_qwen3_adapter_cpu_mocked():
    import torch
    from transformers import Qwen2Config, Qwen2Model
    from fast_tts.qwen3 import enable as enable_qwen3

    torch.manual_seed(1)
    talker_cfg = Qwen2Config(
        hidden_size=32,
        intermediate_size=64,
        num_hidden_layers=2,
        num_attention_heads=4,
        num_key_value_heads=2,
        vocab_size=1280,
        max_position_embeddings=64,
    )
    talker_cfg.codec_eos_token_id = 10
    talker_cfg.num_code_groups = 4

    pred_cfg = Qwen2Config(
        hidden_size=32,
        intermediate_size=64,
        num_hidden_layers=1,
        num_attention_heads=4,
        num_key_value_heads=2,
        vocab_size=64,
        max_position_embeddings=32,
    )
    pred_cfg.num_code_groups = 4

    talker_backbone = Qwen2Model(talker_cfg).float().eval()
    codec_embed = torch.nn.Embedding(1280, 32).float()
    codec_head = torch.nn.Linear(32, 1280, bias=False).float()
    # Bias token 10 (EOS) slightly higher after first steps or allow sampling
    pred_backbone = Qwen2Model(pred_cfg).float().eval()
    pred_backbone.codec_embedding = torch.nn.ModuleList([torch.nn.Embedding(64, 32).float() for _ in range(3)])

    code_predictor = types.SimpleNamespace(
        small_to_mtp_projection=torch.nn.Identity(),
        model=pred_backbone,
        lm_head=torch.nn.ModuleList([torch.nn.Linear(32, 64, bias=False).float() for _ in range(3)]),
        get_input_embeddings=lambda: pred_backbone.codec_embedding,
    )

    class MockTalker(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.model = talker_backbone
            self.code_predictor = code_predictor
            self.codec_head = codec_head
            self._embed = codec_embed
            self.rope_deltas = None

        def get_input_embeddings(self):
            return self._embed

        def forward(self, inputs_embeds, attention_mask=None, **kwargs):
            out = self.model(inputs_embeds=inputs_embeds, attention_mask=attention_mask, use_cache=True)
            logits = self.codec_head(out.last_hidden_state)
            return types.SimpleNamespace(
                past_key_values=out.past_key_values,
                past_hidden=out.last_hidden_state[:, -1:, :].clone(),
                generation_step=0,
                logits=logits,
            )

    class MockSpeechTokenizer:
        sample_rate = 24000

        def decode(self, payload):
            codes = payload["audio_codes"]  # [1, T, C]
            n_frames = codes.shape[1]
            return [torch.ones(n_frames * 1920, dtype=torch.float32) * 0.25], 24000

    talker = MockTalker()
    inner = types.SimpleNamespace(
        talker=talker,
        speech_tokenizer=MockSpeechTokenizer(),
        config=types.SimpleNamespace(talker_config=talker_cfg),
        parameters=talker.parameters,
    )

    class MockQwen3Model:
        def __init__(self):
            self.model = inner
            self.sample_rate = 24000

        def _prepare_generation(self, **kwargs):
            tie = torch.randn(1, 5, 32)
            tam = torch.ones(1, 5, dtype=torch.long)
            tth = torch.randn(1, 3, 32)
            tpe = torch.randn(1, 1, 32)
            return inner, talker, talker_cfg, tie, tam, tth, tpe, None

    adapter = enable_qwen3(MockQwen3Model(), max_seq_len=64, dtype=torch.float32, device="cpu", seed=7)
    chunks = list(
        adapter.stream_voice_clone(
            text="Hello Mana!",
            language="english",
            ref_audio="ignored.wav",
            ref_text="ignored",
            max_new_tokens=10,
            min_new_tokens=3,
            chunk_size=4,
            repetition_penalty=1.08,
        )
    )
    assert len(chunks) >= 1
    assert all(sr == 24000 and len(audio) > 0 for audio, sr, _ in chunks)

    wavs, sr = adapter.generate_voice_clone(
        text="Hello Mana!",
        language="english",
        ref_audio="ignored.wav",
        ref_text="ignored",
        max_new_tokens=6,
        min_new_tokens=2,
    )
    assert sr == 24000 and len(wavs) == 1 and len(wavs[0]) > 0
    print("qwen3 adapter CPU: streaming + non-streaming mocked clone ok")


def check_fish_adapter_cpu_mocked():
    import torch
    from fast_tts.fish import FishAudioStream, FishFastAdapter, generate_streaming_audio, wrap_decode_one_token

    calls = []

    def fake_decode_one_token_ar(
        model, x, input_pos, temperature, top_p, repetition_penalty,
        audio_masks=None, audio_parts=None, previous_tokens=None,
    ):
        calls.append(x.shape[-1])
        return torch.full((11, 1), int(input_pos[0].item()), dtype=torch.long)

    wrapped = wrap_decode_one_token(fake_decode_one_token_ar, device="cpu")
    res_prefill = wrapped(
        model=object(),
        x=torch.zeros(1, 11, 4, dtype=torch.long),
        input_pos=torch.arange(4, dtype=torch.long),
        temperature=torch.tensor(0.7),
        top_p=torch.tensor(0.8),
        repetition_penalty=torch.tensor(1.1),
    )
    assert res_prefill.shape == (11, 1) and calls[-1] == 4

    res_step = wrapped(
        model=object(),
        x=torch.zeros(1, 11, 1, dtype=torch.long),
        input_pos=torch.tensor([7], dtype=torch.long),
        temperature=torch.tensor(0.7),
        top_p=torch.tensor(0.8),
        repetition_penalty=torch.tensor(1.1),
    )
    assert torch.all(res_step == 7) and wrapped.step_graph.eager_fallback is True

    class MockDac:
        device = torch.device("cpu")
        sample_rate = 44100

        def decode(self, indices, feature_lengths):
            # indices: [1, C, T] -> 512 samples per frame
            t = indices.shape[-1]
            return torch.ones((1, 1, t * 512), dtype=torch.float32), None

    adapter = FishFastAdapter(decoder_model=MockDac(), first_chunk_tokens=4, chunk_tokens=6, left_context_tokens=2, overlap_samples=64)
    frames = [torch.full((10,), i, dtype=torch.long) for i in range(15)]
    out_chunks = list(adapter.stream_decode_codes(frames))
    assert len(out_chunks) == 3  # 4 + 6 + 5 frames
    assert out_chunks[-1][2]["is_final"] is True
    total_samples = sum(len(a) for a, _, _ in out_chunks)
    assert total_samples == 15 * 512

    # With an exact chunk boundary, finish must still emit the held overlap.
    exact = list(adapter.stream_decode_codes(frames[:10]))
    assert sum(len(audio) for audio, _, _ in exact) == 10 * 512
    assert exact[-1][2]["is_final"]

    emitted = []

    def generate_long(decode_one_token):
        for i in range(5):
            decode_one_token(x=torch.full((1, 11, 1), i, dtype=torch.long))
        assert len(emitted) == 1  # First audio reached the callback during token generation.
        yield types.SimpleNamespace(action="sample", codes=torch.stack(frames[:6], dim=1))
        yield types.SimpleNamespace(action="next", codes=None)

    stream = FishAudioStream(MockDac(), chunker=StreamingChunker(4, 6, left_context_tokens=2))
    generate_streaming_audio(generate_long, lambda **_: None, stream, emitted.append)
    assert sum(len(audio) for audio in emitted) == 6 * 512
    print("fish adapter CPU: wrap_decode_one_token + stream_decode_codes ok")


def check_registry():
    assert PROVIDER_DEFAULTS == {
        "cosyvoice3": "fast_tts",
        "qwen3tts": "fast_tts",
        "fish": "compile",
    }
    assert resolve_backend("cosyvoice3", {}) == "fast_tts"
    assert resolve_backend("qwen3tts", {}) == "fast_tts"
    assert resolve_backend("fish", {}) == "compile"
    assert resolve_backend("qwen3tts", {"QWEN3_TTS_FAST_BACKEND": "faster_qwen3_tts"}) == "faster_qwen3_tts"
    assert resolve_backend("fish", {"FISH_TTS_FAST_BACKEND": "FAST_TTS"}) == "fast_tts"
    assert resolve_backend("fish", {"FISH_TTS_FAST_BACKEND": "auto"}) == "compile"
    try:
        resolve_backend("unknown", {})
        raise AssertionError("expected ValueError")
    except ValueError:
        pass
    try:
        resolve_backend("fish", {"FISH_TTS_FAST_BACKEND": "bogus"})
        raise AssertionError("expected ValueError")
    except ValueError:
        pass
    print("registry: defaults and env overrides ok")


def check_benchmark_harness():
    bench_dir = os.path.join(os.path.dirname(__file__), "benchmarks")
    sys.path.insert(0, bench_dir)
    import bench_fast_tts as bench  # noqa: E402

    # Never allow gpt-sovits-alice.wav
    try:
        bench.validate_ref_audio(os.path.join("tts-service", "references", "gpt-sovits-alice.wav"))
        raise AssertionError("expected ValueError for alice clip")
    except ValueError:
        pass
    assert os.path.basename(bench.validate_ref_audio(bench.DEFAULT_REF_AUDIO)) == "gpt-sovits-mitsuki.wav"

    # Contention detection helpers
    gpus = bench.parse_gpu_memory_csv("6144, 16384\n")
    assert gpus == [(6144, 16384)]
    apps = bench.parse_compute_apps_csv("C:\\Games\\ffxiv_dx11.exe, 4200\n")
    assert apps == [("ffxiv_dx11.exe", 4200)]
    contended, reasons = bench.evaluate_gpu_contention(gpus, apps, ["explorer.exe"])
    assert contended and any("ffxiv_dx11.exe" in r for r in reasons)

    idle_contended, _ = bench.evaluate_gpu_contention([(512, 16384)], [], ["explorer.exe"])
    assert not idle_contended

    # Dry run & format-table
    assert bench.main(["--dry-run"]) == 0
    sample_report = {
        "results": [
            {
                "provider": "cosyvoice3",
                "backend": "fast_tts",
                "status": "ok",
                "startup_s": 12.3,
                "ttfa_s": 0.456,
                "total_s": 1.234,
                "audio_s": 3.0,
                "rtf": 0.411,
                "vram_resident_mb": 4000,
                "vram_peak_mb": 4500,
            }
        ]
    }
    md = bench.format_markdown_table(sample_report)
    assert "| cosyvoice3 | fast_tts | ok |" in md
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8") as tmp:
        json.dump(sample_report, tmp)
        tmp_path = tmp.name
    try:
        assert bench.main(["--format-table", tmp_path]) == 0
    finally:
        os.remove(tmp_path)
    print("benchmark harness: dry-run, contention guard, and table formatting ok")


def check_flow_graph_matches_eager():
    """A graphed estimator gives what the module gives, for a new shape and for a replayed one."""
    try:
        import torch
    except ImportError:
        print("flow graph: skipped (no torch)")
        return
    if not torch.cuda.is_available():
        print("flow graph: skipped (no CUDA)")
        return
    from fast_tts.flow_graph import GraphedEstimator

    class Toy(torch.nn.Module):
        def __init__(self):
            super().__init__()
            self.a = torch.nn.Conv1d(80, 80, 3, padding=1)

        def forward(self, x, mask, mu, t, spks, cond, streaming=False):
            h = self.a(x * mask + mu + cond) + spks.unsqueeze(-1) + t.view(-1, 1, 1)
            return torch.tanh(h) * (0.5 if streaming else 1.0)

    toy = Toy().cuda().eval()
    graphed = GraphedEstimator(toy, max_graphs=2)
    with torch.inference_mode():
        for length in (50, 50, 75, 50, 100, 125):
            args = [torch.randn(2, 80, length, device="cuda"), torch.ones(2, 1, length, device="cuda"),
                    torch.randn(2, 80, length, device="cuda"), torch.rand(2, device="cuda"),
                    torch.randn(2, 80, device="cuda"), torch.randn(2, 80, length, device="cuda")]
            for streaming in (False, True):
                assert torch.allclose(graphed(*args, streaming=streaming), toy(*args, streaming=streaming), atol=1e-5)
    assert len(graphed.graphs) == 2 and not graphed.eager                      # kept to max_graphs
    print("flow graph: matches the module, new and replayed shapes")


def check_decoder_matches_plain_forward():
    try:
        import torch
        from transformers import Qwen2Config, Qwen2Model
    except ImportError:
        print("decoder: skipped (no torch/transformers)")
        return
    if not torch.cuda.is_available():
        print("decoder: skipped (no CUDA)")
        return
    from fast_tts.decoder import GraphDecoder
    torch.manual_seed(0)
    cfg = Qwen2Config(hidden_size=64, intermediate_size=128, num_hidden_layers=2, num_attention_heads=4,
                      num_key_value_heads=2, vocab_size=10, max_position_embeddings=256)
    backbone = Qwen2Model(cfg).cuda().float().eval()
    head = torch.nn.Linear(64, 40, bias=False).cuda().float()
    embed = torch.nn.Embedding(40, 64).cuda().float()
    dec = GraphDecoder(backbone, head, embed, max_cache_len=128, dtype=torch.float32)

    def plain(embeds):
        with torch.inference_mode():
            return head(backbone(inputs_embeds=embeds).last_hidden_state[:, -1]).softmax(-1)[0].cpu().numpy()

    for prompt_len in (9, 5):                             # a second prompt reuses the graph and the cache
        prompt = torch.randn(1, prompt_len, 64, device="cuda")
        probs, pos = dec.prefill(prompt)
        seq = prompt
        assert np.allclose(probs, plain(seq), atol=1e-4)
        for token in (3, 17, 3, 31, 0, 12):
            seq = torch.cat([seq, embed.weight[token].reshape(1, 1, -1)], dim=1)
            probs = dec.step(token, pos); pos += 1
            assert np.allclose(probs, plain(seq), atol=1e-4), (prompt_len, token)
    print("decoder: graph steps match a plain forward")


if __name__ == "__main__":
    check_sampler_matches_upstream()
    check_repetition_fallback()
    print("sampler: same candidates as upstream; repetition fallback holds")
    check_sampler_extensions()
    check_streaming_helpers()
    check_prompt_alignment()
    check_graph_cache_and_static_step_cpu_fallback()
    check_decoder_cpu_eager_modes()
    check_qwen3_adapter_cpu_mocked()
    check_fish_adapter_cpu_mocked()
    check_registry()
    check_benchmark_harness()
    check_flow_graph_matches_eager()
    check_decoder_matches_plain_forward()
    print("ok")
