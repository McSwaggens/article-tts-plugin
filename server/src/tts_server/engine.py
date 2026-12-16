"""Lazy model residency and serialized generation.

Models load on first use (or /warmup) and are dropped again when nothing has
been synthesized for a while. A single asyncio lock serializes loading and
generation: there is one Metal GPU and MLX generation is not concurrency-safe.
Downloading weights only uses the network and disk, so it happens outside that
lock.
"""

import asyncio
import gc
import logging
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

import numpy as np

from . import alignment, weights
from .registry import MODELS, voice_kwargs
from .spoken import Spoken
from .wavio import wav_bytes

log = logging.getLogger("tts-server")

_models: dict[str, object] = {}
_preparing: dict[str, asyncio.Task] = {}  # model id -> its one download-and-load task
_downloads: dict[str, weights.Progress] = {}
_errors: dict[str, "ModelUnavailable"] = {}  # last failure, cleared by the next attempt
_gen_lock = asyncio.Lock()
_active = 0  # synth() calls in progress
_last_used = 0.0  # when a model was last asked for, time.monotonic()
_aligner = None  # the word-timing model, once loaded
_aligner_task: asyncio.Task | None = None
_aligner_retry_at = 0.0  # after a failure, leave it alone until then


class ModelUnavailable(Exception):
    """A model could not be prepared. `stage` is "download" or "load"; the
    message is safe to show to the user."""

    def __init__(self, stage: str, message: str):
        super().__init__(message)
        self.stage = stage


class Abandoned(Exception):
    """The client went away before its clip was started."""


# The *_ids()/downloads()/errors() readers run on FastAPI worker threads while
# the event loop mutates these dicts, hence the list() copies before iterating.


def loaded_ids() -> list[str]:
    return sorted(list(_models))


def loading_ids() -> list[str]:
    """Models being prepared, whether downloading, queued or loading."""
    return sorted(list(_preparing))


def cached_ids() -> list[str]:
    """Models that can be loaded without downloading weights."""
    return sorted(
        mid
        for mid, spec in MODELS.items()
        if mid in _models or (mid not in _downloads and weights.cached_path(spec.repo))
    )


def downloads() -> dict[str, dict]:
    return {
        mid: {"downloaded_bytes": p.downloaded, "total_bytes": p.total}
        for mid, p in list(_downloads.items())
    }


def errors() -> dict[str, dict]:
    return {mid: {"stage": e.stage, "message": str(e)} for mid, e in list(_errors.items())}


def _fetch(model_id: str) -> Path:
    repo = MODELS[model_id].repo
    # Use a complete local copy as is: asking the Hub first could turn loading
    # a cached model into a multi-gigabyte update.
    path = weights.cached_path(repo)
    if path:
        return path
    log.info("downloading weights for %s (%s)…", model_id, repo)
    progress = weights.Progress()
    _downloads[model_id] = progress
    try:
        return weights.download(repo, progress)
    finally:
        _downloads.pop(model_id, None)


def _load(model_id: str, path: Path):
    from mlx_audio.tts.utils import load_model  # slow import, keep off startup

    log.info("loading model %s…", model_id)
    return load_model(path)


async def _prepare(model_id: str):
    try:
        try:
            path = await asyncio.to_thread(_fetch, model_id)
        except Exception as e:
            log.exception("downloading weights for %s failed", model_id)
            raise ModelUnavailable(
                "download", f"Couldn't download the voice model: {weights.describe_error(e)}"
            ) from e
        try:
            async with _gen_lock:
                model = await asyncio.to_thread(_load, model_id, path)
        except Exception as e:
            log.exception("loading model %s failed", model_id)
            raise ModelUnavailable(
                "load", f"Couldn't load the voice model ({type(e).__name__}). See the server log."
            ) from e
        _models[model_id] = model
        log.info("model %s ready", model_id)
        return model
    except ModelUnavailable as e:
        _errors[model_id] = e
        raise
    finally:
        _preparing.pop(model_id, None)


def warm(model_id: str) -> asyncio.Task | None:
    """Start preparing a model unless it is resident. Idempotent: concurrent
    callers share one task. Must be called on the event loop."""
    global _last_used
    _last_used = time.monotonic()
    if model_id in _models:
        return None
    task = _preparing.get(model_id)
    if task is None:
        _errors.pop(model_id, None)
        task = asyncio.get_running_loop().create_task(_prepare(model_id))
        # Failures are kept in _errors; mark them retrieved if nobody awaits.
        task.add_done_callback(lambda t: t.cancelled() or t.exception())
        _preparing[model_id] = task
    return task


async def _ensure_loaded(model_id: str):
    task = warm(model_id)
    if task is None:
        return _models[model_id]
    return await asyncio.shield(task)  # a cancelled request must not stop the others


async def _prepare_aligner() -> None:
    global _aligner, _aligner_retry_at
    try:
        path = await asyncio.to_thread(weights.cached_path, alignment.REPO)
        if path is None:
            log.info("downloading the word-timing model (%s)…", alignment.REPO)
            path = await asyncio.to_thread(weights.download, alignment.REPO, weights.Progress())
        async with _gen_lock:
            _aligner = await asyncio.to_thread(alignment.load, path)
        log.info("word-timing model ready")
    except Exception:
        log.exception("word timings are unavailable for now")
        _aligner_retry_at = time.monotonic() + 300


def warm_aligner(may_download: bool) -> None:
    """Start preparing the word-timing model unless it is ready or on its way.
    Speech never waits for it. Must be called on the event loop."""
    global _aligner_task
    if _aligner is not None or (_aligner_task and not _aligner_task.done()):
        return
    if time.monotonic() < _aligner_retry_at:
        return
    if not may_download and weights.cached_path(alignment.REPO) is None:
        return
    _aligner_task = asyncio.get_running_loop().create_task(_prepare_aligner())


async def unload_when_idle(after_s: float) -> None:
    """Runs for as long as the server does, freeing the models' memory whenever
    none has been used for `after_s` seconds. The next request loads them again."""
    global _aligner
    while True:
        await asyncio.sleep(min(30, after_s))
        async with _gen_lock:
            busy = _active or _preparing or (_aligner_task and not _aligner_task.done())
            if busy or not (_models or _aligner) or time.monotonic() - _last_used < after_s:
                continue
            _models.clear()
            _aligner = None
            await asyncio.to_thread(_free_memory)
            log.info("unloaded the models after %d idle minutes", after_s / 60)


def _free_memory() -> None:
    import mlx.core as mx

    gc.collect()
    mx.clear_cache()


async def synth(
    model_id: str,
    text: str,
    voice: str,
    speed: float,
    want_words: bool = False,
    context: str = "",
    is_abandoned: Callable[[], Awaitable[bool]] | None = None,
) -> tuple[bytes, int, float, list[tuple[int, int, int]]]:
    """Synthesize one chunk. Returns (wav_bytes, sample_rate, applied_speed,
    words), where words is empty unless wanted and available; see alignment.py.
    Raises ModelUnavailable if the model can't be downloaded or loaded, and
    Abandoned if is_abandoned() says so when its turn comes."""
    global _active, _last_used
    _active += 1
    try:
        return await _synth(model_id, Spoken(text, context), voice, speed, want_words, is_abandoned)
    finally:
        _active -= 1
        _last_used = time.monotonic()


async def _synth(model_id: str, spoken: Spoken, voice: str, speed: float, want_words: bool, is_abandoned):
    spec = MODELS[model_id]
    model = await _ensure_loaded(model_id)
    if want_words:
        warm_aligner(may_download=True)
    async with _gen_lock:
        if is_abandoned and await is_abandoned():
            raise Abandoned
        kwargs = {**spec.generate_kwargs, **voice_kwargs(spec, voice)}
        kwargs["text"] = spoken.text
        kwargs["voice"] = voice
        applied = 1.0
        if spec.supports_speed:
            kwargs["speed"] = speed
            applied = speed

        def run() -> tuple[np.ndarray, int]:
            segments = []
            sample_rate = None
            for r in model.generate(**kwargs):
                segments.append(np.asarray(r.audio, dtype=np.float32))
                sample_rate = getattr(r, "sample_rate", None) or sample_rate
            if not segments:
                raise RuntimeError("model produced no audio")
            audio = np.concatenate(segments) if len(segments) > 1 else segments[0]
            return audio, sample_rate or getattr(model, "sample_rate", 24000)

        audio, sample_rate = await asyncio.to_thread(run)
        words = []
        if want_words and _aligner is not None:
            try:
                words = await asyncio.to_thread(
                    alignment.align, _aligner, audio, sample_rate, spoken.text
                )
                words = spoken.original(words)
            except Exception:
                log.exception("word timing failed (len=%d)", len(spoken.text))
        return wav_bytes(audio, sample_rate), sample_rate, applied, words
