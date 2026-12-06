"""#1474: Shared CUDA graph capture lock, autocast guard, shape-keyed LRU graph
cache, and single-shape static-buffer step graph with automatic eager fallback.
"""
from __future__ import annotations

from collections import OrderedDict
import contextlib
import sys
import threading
import traceback
from typing import Any, Callable

import torch

# Held while a graph is captured: a device-wide call (torch.cuda.synchronize)
# from another thread during a capture is an error, so code that makes one takes
# this first.
capture_lock = threading.Lock()


def autocast_uncached():
    """The caller's autocast, with its weight-cast cache off: a cast cached during a
    capture is freed after it, and the graph would then read freed memory on replay
    (e.g. CosyVoice flow runs under fp16 autocast).
    """
    if not torch.is_autocast_enabled():
        return contextlib.nullcontext()
    return torch.autocast("cuda", dtype=torch.get_autocast_gpu_dtype(), cache_enabled=False)


def _iter_tensors(obj: Any):
    """Yield torch.Tensor instances inside nested tuples/lists/dicts."""
    if torch.is_tensor(obj):
        yield obj
    elif isinstance(obj, (tuple, list)):
        for item in obj:
            yield from _iter_tensors(item)
    elif isinstance(obj, dict):
        for value in obj.values():
            yield from _iter_tensors(value)


def _clone_value(obj: Any):
    """Clone tensors inside nested tuples/lists/dicts."""
    if torch.is_tensor(obj):
        return obj.clone()
    if isinstance(obj, tuple):
        return tuple(_clone_value(item) for item in obj)
    if isinstance(obj, list):
        return [_clone_value(item) for item in obj]
    if isinstance(obj, dict):
        return {key: _clone_value(value) for key, value in obj.items()}
    return obj


def _copy_into(static_obj: Any, live_obj: Any) -> bool:
    """Copy live tensor contents into matching static buffers; return False on shape/dtype/structure mismatch."""
    if static_obj is None and live_obj is None:
        return True
    if torch.is_tensor(static_obj):
        if not torch.is_tensor(live_obj):
            return False
        if static_obj.shape != live_obj.shape or static_obj.dtype != live_obj.dtype or static_obj.device != live_obj.device:
            return False
        static_obj.copy_(live_obj)
        return True
    if isinstance(static_obj, (tuple, list)):
        if not isinstance(live_obj, (tuple, list)) or len(static_obj) != len(live_obj):
            return False
        return all(_copy_into(s, a) for s, a in zip(static_obj, live_obj))
    if isinstance(static_obj, dict):
        if not isinstance(live_obj, dict) or set(static_obj.keys()) != set(live_obj.keys()):
            return False
        return all(_copy_into(static_obj[k], live_obj[k]) for k in static_obj)
    return static_obj == live_obj


def _shape_signature(obj: Any):
    """Return a hashable shape/dtype/value signature for cache keys."""
    if torch.is_tensor(obj):
        return ("T", tuple(obj.shape), str(obj.dtype), obj.device.type)
    if isinstance(obj, (tuple, list)):
        return tuple(_shape_signature(x) for x in obj)
    if isinstance(obj, dict):
        return tuple((k, _shape_signature(v)) for k, v in sorted(obj.items()))
    return obj


class CudaGraphCache:
    """Shape-keyed LRU cache of CUDA graphs with automatic eager fallback."""

    def __init__(
        self,
        fn: Callable[..., Any],
        max_graphs: int = 8,
        warmup_runs: int = 2,
        capture_error_mode: str = "thread_local",
        clone_output: bool = True,
        key_fn: Callable[..., Any] | None = None,
    ):
        self.fn = fn
        self.max_graphs = max(1, int(max_graphs))
        self.warmup_runs = max(1, int(warmup_runs))
        self.capture_error_mode = capture_error_mode
        self.clone_output = clone_output
        self.key_fn = key_fn
        self.graphs: OrderedDict[Any, tuple[Any, tuple[Any, ...], dict[str, Any], Any]] = OrderedDict()
        self.eager: set[Any] = set()

    def clear(self) -> None:
        self.graphs.clear()
        self.eager.clear()

    def make_key(self, args: tuple[Any, ...], kwargs: dict[str, Any]):
        if self.key_fn is not None:
            return self.key_fn(*args, **kwargs)
        return (_shape_signature(args), _shape_signature(kwargs))

    @staticmethod
    def _cuda_ready(args: tuple[Any, ...], kwargs: dict[str, Any]) -> bool:
        if not torch.cuda.is_available():
            return False
        tensors = list(_iter_tensors(args)) + list(_iter_tensors(kwargs))
        return bool(tensors) and all(t.is_cuda for t in tensors)

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        if not self._cuda_ready(args, kwargs):
            return self.fn(*args, **kwargs)

        key = self.make_key(args, kwargs)
        if key in self.eager:
            return self.fn(*args, **kwargs)

        entry = self.graphs.get(key)
        if entry is None:
            entry = self._capture(key, args, kwargs)
            if entry is None:
                return self.fn(*args, **kwargs)
        else:
            self.graphs.move_to_end(key)

        graph, static_args, static_kwargs, out = entry
        if not _copy_into(static_args, args) or not _copy_into(static_kwargs, kwargs):
            return self.fn(*args, **kwargs)
        graph.replay()
        return _clone_value(out) if self.clone_output else out

    @torch.inference_mode()
    def _capture(self, key: Any, args: tuple[Any, ...], kwargs: dict[str, Any]):
        try:
            with capture_lock, autocast_uncached():
                static_args = tuple(_clone_value(a) for a in args)
                static_kwargs = {k: _clone_value(v) for k, v in kwargs.items()}
                side = torch.cuda.Stream()
                side.wait_stream(torch.cuda.current_stream())
                with torch.cuda.stream(side):
                    for _ in range(self.warmup_runs):
                        self.fn(*static_args, **static_kwargs)
                torch.cuda.current_stream().wait_stream(side)
                graph = torch.cuda.CUDAGraph()
                with torch.cuda.graph(graph, capture_error_mode=self.capture_error_mode):
                    out = self.fn(*static_args, **static_kwargs)
        except Exception as exc:
            print(f"CUDA graph capture failed for {key}: {exc!r}", file=sys.stderr, flush=True)
            traceback.print_exc()
            self.eager.add(key)
            return None

        if len(self.graphs) >= self.max_graphs:
            self.graphs.popitem(last=False)
        entry = (graph, static_args, static_kwargs, out)
        self.graphs[key] = entry
        return entry


class StaticStepGraph:
    """Single-shape static-buffer CUDA graph capture & replay helper for fixed-shape
    decode steps (e.g. Qwen3's 15-step predictor loop or Fish's decode_one_token_ar),
    with automatic eager fallback on CPU or capture failure.
    """

    def __init__(
        self,
        step_fn: Callable[..., Any],
        static_inputs: Any = None,
        pre_step: Callable[[], None] | None = None,
        warmup_runs: int = 3,
        capture_error_mode: str = "thread_local",
        device: str | torch.device | None = None,
        clone_output: bool = True,
    ):
        self.step_fn = step_fn
        self.static_inputs = static_inputs
        self.pre_step = pre_step
        self.warmup_runs = max(1, int(warmup_runs))
        self.capture_error_mode = capture_error_mode
        self.device = device
        self.clone_output = clone_output

        self.graph = None
        self.captured = False
        self.eager_fallback = False
        self._static_args: tuple[Any, ...] = ()
        self._static_kwargs: dict[str, Any] = {}
        self._output: Any = None

    def reset(self) -> None:
        self.graph = None
        self.captured = False
        self.eager_fallback = False
        self._output = None
        if self.static_inputs is None:
            self._static_args = ()
            self._static_kwargs = {}

    def _can_use_cuda(self, args: tuple[Any, ...], kwargs: dict[str, Any]) -> bool:
        if not torch.cuda.is_available():
            return False
        if self.device is not None and torch.device(self.device).type != "cuda":
            return False
        tensors = (
            list(_iter_tensors(args))
            + list(_iter_tensors(kwargs))
            + list(_iter_tensors(self.static_inputs))
        )
        if not tensors:
            return self.device is not None and torch.device(self.device).type == "cuda"
        return all(t.is_cuda for t in tensors)

    def _init_static_buffers(self, args: tuple[Any, ...], kwargs: dict[str, Any]) -> bool:
        if self.static_inputs is not None:
            if isinstance(self.static_inputs, dict):
                self._static_args = ()
                self._static_kwargs = dict(self.static_inputs)
                if args:
                    return False
                if kwargs:
                    return _copy_into(self._static_kwargs, kwargs)
                return True
            if isinstance(self.static_inputs, (tuple, list)):
                self._static_args = tuple(self.static_inputs)
                self._static_kwargs = {}
                if kwargs:
                    return False
                if args:
                    return _copy_into(self._static_args, args)
                return True
        self._static_args = tuple(_clone_value(a) for a in args)
        self._static_kwargs = {k: _clone_value(v) for k, v in kwargs.items()}
        return True

    def _run_eager(self, args: tuple[Any, ...], kwargs: dict[str, Any]) -> Any:
        if self.pre_step is not None:
            self.pre_step()
        if not args and not kwargs and self.static_inputs is not None:
            if isinstance(self.static_inputs, dict):
                return self.step_fn(**self.static_inputs)
            if isinstance(self.static_inputs, (tuple, list)):
                return self.step_fn(*self.static_inputs)
        return self.step_fn(*args, **kwargs)

    @torch.inference_mode()
    def capture(self, *args: Any, **kwargs: Any) -> bool:
        if not self._can_use_cuda(args, kwargs):
            self.eager_fallback = True
            return False
        if not self._init_static_buffers(args, kwargs):
            self.eager_fallback = True
            return False
        try:
            with capture_lock, autocast_uncached():
                side = torch.cuda.Stream()
                side.wait_stream(torch.cuda.current_stream())
                with torch.cuda.stream(side):
                    for _ in range(self.warmup_runs):
                        if self.pre_step is not None:
                            self.pre_step()
                        self.step_fn(*self._static_args, **self._static_kwargs)
                torch.cuda.current_stream().wait_stream(side)
                if self.pre_step is not None:
                    self.pre_step()
                self.graph = torch.cuda.CUDAGraph()
                with torch.cuda.graph(self.graph, capture_error_mode=self.capture_error_mode):
                    self._output = self.step_fn(*self._static_args, **self._static_kwargs)
            self.captured = True
            self.eager_fallback = False
            return True
        except Exception as exc:
            print(f"StaticStepGraph capture failed: {exc!r}", file=sys.stderr, flush=True)
            traceback.print_exc()
            self.graph = None
            self.captured = False
            self.eager_fallback = True
            return False

    @torch.inference_mode()
    def run(self, *args: Any, **kwargs: Any) -> Any:
        if self.eager_fallback or not self._can_use_cuda(args, kwargs):
            self.eager_fallback = True
            return self._run_eager(args, kwargs)

        if not self.captured:
            if not self.capture(*args, **kwargs):
                return self._run_eager(args, kwargs)
        else:
            if self.static_inputs is None:
                if not _copy_into(self._static_args, args) or not _copy_into(self._static_kwargs, kwargs):
                    return self._run_eager(args, kwargs)
            elif isinstance(self.static_inputs, dict):
                if args or (kwargs and not _copy_into(self._static_kwargs, kwargs)):
                    return self._run_eager(args, kwargs)
            elif isinstance(self.static_inputs, (tuple, list)):
                if kwargs or (args and not _copy_into(self._static_args, args)):
                    return self._run_eager(args, kwargs)

        if self.pre_step is not None:
            self.pre_step()
        self.graph.replay()
        return _clone_value(self._output) if self.clone_output else self._output

    __call__ = run
