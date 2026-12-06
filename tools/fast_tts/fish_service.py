"""Mana's PCM endpoint on the native Fish Speech worker."""
import asyncio
from http import HTTPStatus
from queue import Queue
from threading import Event
from typing import Annotated

import numpy as np
import torch
from kui.asgi import Body, HTTPException, StreamResponse, request

from fish_speech.utils import set_seed
from fish_speech.utils.schema import ServeTTSRequest

from .fish import FishAudioStream, generate_streaming_audio


class StreamCancelled(Exception):
    pass


def install(t2s, routes):
    stock_generate = t2s.generate_long

    @torch.inference_mode()
    def stream_request(engine, req, queue, cancelled, model, decode_one_token):
        def decode(**step):
            if cancelled.is_set():
                raise StreamCancelled
            return decode_one_token(**step)

        def emit(samples):
            if samples.size:
                queue.put(np.clip(samples * 32768, -32768, 32767).astype("<i2").tobytes())

        try:
            if cancelled.is_set():
                return
            tokens, texts = [], []
            if req.reference_id is not None:
                tokens, texts = engine.load_by_id(req.reference_id, req.use_memory_cache)
            elif req.references:
                tokens, texts = engine.load_by_hash(req.references, req.use_memory_cache)
            if req.seed is not None:
                set_seed(req.seed)

            decoder = engine.decoder_model
            generate_streaming_audio(
                stock_generate, decode, FishAudioStream(decoder), emit,
                model=model, device=decoder.device, text=req.text,
                max_new_tokens=req.max_new_tokens, top_p=req.top_p,
                repetition_penalty=req.repetition_penalty, temperature=req.temperature,
                prompt_tokens=tokens, prompt_text=texts,
            )
        except StreamCancelled:
            pass
        except Exception as error:
            queue.put(error)
        finally:
            queue.put(None)

    def generate_long(*, mana_stream=None, **kwargs):
        if mana_stream is None:
            yield from stock_generate(**kwargs)
        else:
            stream_request(*mana_stream, **kwargs)

    t2s.generate_long = generate_long

    @routes.http.post("/v1/mana-stream")
    async def stream_pcm(req: Annotated[ServeTTSRequest, Body(exclusive=True)]):
        state = request.app.state
        if state.max_text_length > 0 and len(req.text) > state.max_text_length:
            raise HTTPException(HTTPStatus.BAD_REQUEST, content="Text is too long")
        manager = state.model_manager
        engine = manager.tts_inference_engine
        queue, cancelled = Queue(), Event()

        # Submit under the same lock as device swaps. The native worker finishes
        # this request before applying a subsequent swap to either model.
        with manager.device_lock:
            if not engine.compile or engine.decoder_model.device.type != "cuda":
                raise HTTPException(HTTPStatus.SERVICE_UNAVAILABLE, content="Compiled Fish on CUDA is unavailable")
            engine.llama_queue.put(t2s.GenerateRequest(
                request={"mana_stream": (engine, req, queue, cancelled)}, response_queue=queue,
            ))
        try:
            first = await asyncio.to_thread(queue.get)
            if not isinstance(first, bytes):
                raise HTTPException(HTTPStatus.INTERNAL_SERVER_ERROR, content="Fish stream failed before producing audio") from (
                    first if isinstance(first, Exception) else None
                )
        except BaseException:
            cancelled.set()
            raise

        async def body():
            try:
                yield first
                while (chunk := await asyncio.to_thread(queue.get)) is not None:
                    if isinstance(chunk, Exception):
                        raise RuntimeError("Fish failed during streaming") from chunk
                    yield chunk
            finally:
                cancelled.set()

        return StreamResponse(iterable=body(), content_type="audio/pcm",
                              headers={"X-Mana-Sample-Rate": str(engine.decoder_model.sample_rate)})
