"""FastAPI app exposing the local TTS engine on 127.0.0.1:8765."""

import asyncio
import json
import logging
import os
import re
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import engine
from .registry import DEFAULT_MODEL, MODELS, get_spec, voice_ids
from .spoken import Spoken

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("tts-server")

HOST = "127.0.0.1"
PORT = int(os.environ.get("TTS_PORT", "8765"))

# Minutes without speech before the models are dropped from memory; 0 keeps them.
IDLE_MINUTES = float(os.environ.get("TTS_IDLE_MINUTES", "15"))


@asynccontextmanager
async def lifespan(app: FastAPI):
    task = None
    if IDLE_MINUTES > 0:
        task = asyncio.create_task(engine.unload_when_idle(IDLE_MINUTES * 60))
    yield
    if task:
        task.cancel()


app = FastAPI(title="tts-server", lifespan=lifespan)
# Only the extension may call from a browser. Other web pages can reach loopback
# too, and one request is enough to load a model.
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"moz-extension://.*",
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Applied-Speed", "X-Sample-Rate", "X-Words"],
)


class WarmupBody(BaseModel):
    model: str
    words: bool = False  # also load the word-timing model, if it is downloaded


class SpeakBody(BaseModel):
    text: str
    model: str = DEFAULT_MODEL
    voice: str = ""
    speed: float = Field(default=1.0, ge=0.5, le=3.0)
    words: bool = False  # return word timings in X-Words when available
    context: str = ""  # more of the article, to tell what ambiguous units mean


@app.get("/health")
def health():
    return {
        "status": "ok",
        "loaded": engine.loaded_ids(),
        "loading": engine.loading_ids(),
        "cached": engine.cached_ids(),
        "downloads": engine.downloads(),
        "errors": engine.errors(),
    }


@app.get("/voices")
def voices():
    return {
        "default_model": DEFAULT_MODEL,
        "models": [
            {
                "id": spec.id,
                "repo": spec.repo,
                "supports_speed": spec.supports_speed,
                "default_voice": spec.default_voice,
                "voices": [{"id": v.id, "label": v.label} for v in spec.voices],
            }
            for spec in MODELS.values()
        ],
    }


@app.post("/warmup", status_code=202)
async def warmup(body: WarmupBody):
    if get_spec(body.model) is None:
        raise HTTPException(400, f"unknown model '{body.model}'")
    if body.words:
        engine.warm_aligner(may_download=False)
    return {"loading": engine.warm(body.model) is not None}


@app.post("/speak")
async def speak(body: SpeakBody, request: Request):
    spec = get_spec(body.model)
    if spec is None:
        raise HTTPException(400, f"unknown model '{body.model}'")
    text = body.text.strip()
    if not re.search(r"\w", Spoken(text).text):
        raise HTTPException(400, "nothing to read")
    if len(text) > 2000:
        raise HTTPException(400, "text too long (max 2000 chars per request)")
    voice = body.voice or spec.default_voice
    if voice not in voice_ids(spec):
        raise HTTPException(400, f"unknown voice '{voice}' for model '{spec.id}'")

    try:
        wav, sample_rate, applied, words = await engine.synth(
            spec.id, text, voice, body.speed, body.words, body.context[:20000],
            request.is_disconnected,
        )
    except engine.Abandoned:
        return Response(status_code=499)  # nobody is listening
    except engine.ModelUnavailable as e:
        raise HTTPException(503, {"code": "MODEL_UNAVAILABLE", "stage": e.stage, "message": str(e)})
    except Exception:
        log.exception("synthesis failed (model=%s voice=%s len=%d)", spec.id, voice, len(text))
        raise HTTPException(500, "synthesis failed")

    return Response(
        content=wav,
        media_type="audio/wav",
        headers={
            "X-Applied-Speed": str(applied),
            "X-Sample-Rate": str(sample_rate),
            # [start, end, ms] per word: offsets into the stripped text, and when it starts
            "X-Words": json.dumps(words, separators=(",", ":")),
        },
    )


def run():
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
