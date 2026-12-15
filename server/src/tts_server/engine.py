"""Lazy model residency and serialized generation.

Models load on first use (or /warmup) and stay resident for the life of the
process. A single asyncio lock serializes loading and generation: there is one
Metal GPU and MLX generation is not concurrency-safe. Downloading weights only
uses the network and disk, so it happens outside that lock.
"""

import asyncio
import logging
from pathlib import Path

import numpy as np

from . import weights
from .registry import MODELS
from .wavio import wav_bytes

log = logging.getLogger("tts-server")

_models: dict[str, object] = {}
_preparing: dict[str, asyncio.Task] = {}  # model id -> its one download-and-load task
_downloads: dict[str, weights.Progress] = {}
_errors: dict[str, "ModelUnavailable"] = {}  # last failure, cleared by the next attempt
_gen_lock = asyncio.Lock()


class ModelUnavailable(Exception):
    """A model could not be prepared. `stage` is "download" or "load"; the
    message is safe to show to the user."""

    def __init__(self, stage: str, message: str):
        super().__init__(message)
        self.stage = stage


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
    model = load_model(path)
    if hasattr(model, "repo_id"):
        # Kokoro looks up voice files by repo id and defaults to another repo;
        # ours was downloaded with its voices, so they also work offline.
        model.repo_id = MODELS[model_id].repo
    return model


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


async def synth(model_id: str, text: str, voice: str, speed: float) -> tuple[bytes, int, float]:
    """Synthesize one chunk. Returns (wav_bytes, sample_rate, applied_speed).
    Raises ModelUnavailable if the model can't be downloaded or loaded."""
    spec = MODELS[model_id]
    model = await _ensure_loaded(model_id)
    async with _gen_lock:
        kwargs = dict(spec.generate_kwargs)
        kwargs["text"] = text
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
        return wav_bytes(audio, sample_rate), sample_rate, applied
