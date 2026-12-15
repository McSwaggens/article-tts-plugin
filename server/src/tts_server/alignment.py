"""Word timings for synthesized speech.

The TTS models don't report when each word is spoken, so Whisper does: given
the audio and the text that was read, its cross-attention shows which moment
belongs to which token. The text is known, so nothing is transcribed.
"""

import re
from fractions import Fraction

import numpy as np

REPO = "mlx-community/whisper-large-v3-turbo-asr-fp16"  # about 1.6 GB

WHISPER_RATE = 16000
WINDOW_S = 29.5  # Whisper hears 30 s at most
MAX_SQUEEZE = 1.6  # longer clips are sped up to fit, as far as this
MAX_TOKENS = 430  # of Whisper's 448 text positions, a few are special tokens


def load(path):
    from mlx_audio.stt.utils import load_model  # slow import, keep off startup

    return load_model(path)


def align(model, audio: np.ndarray, sample_rate: int, text: str) -> list[tuple[int, int, int]]:
    """When each word of `text` starts, as (start, end, milliseconds). start and
    end are offsets into `text` in UTF-16 units, as JavaScript counts them.
    Empty if the clip is too long to align."""
    import mlx.core as mx
    from mlx_audio.stt.models.whisper.audio import N_FRAMES, log_mel_spectrogram, pad_or_trim
    from mlx_audio.stt.models.whisper.timing import find_alignment
    from scipy.signal import resample_poly

    duration = len(audio) / sample_rate
    squeeze = max(1.0, duration / WINDOW_S)
    tokenizer = model.get_tokenizer(language="en")
    tokens = tokenizer.encode(" " + text)
    if squeeze > MAX_SQUEEZE or len(tokens) > MAX_TOKENS:
        return []

    ratio = Fraction(WHISPER_RATE / (sample_rate * squeeze)).limit_denominator(1000)
    speech = resample_poly(audio, ratio.numerator, ratio.denominator).astype(np.float32)
    mel = log_mel_spectrogram(mx.array(speech), n_mels=model.dims.n_mels)
    num_frames = min(mel.shape[0], N_FRAMES)
    mel = pad_or_trim(mel, N_FRAMES, axis=0).astype(model.dtype)
    pieces = find_alignment(model, tokenizer, tokens, mel, num_frames)
    if "".join(p.word for p in pieces) != " " + text:
        return []  # offsets would be wrong

    starts = []  # offset of each piece in `text`, and when it starts
    pos = -1
    for piece in pieces:
        starts.append((pos, piece.start))
        pos += len(piece.word)

    words = []
    k = 0
    for m in re.finditer(r"\S+", text):
        if not re.search(r"\w", m.group()):
            continue  # a lone dash is not spoken
        # The piece holding the word's first letter: " word" starts one earlier.
        while k + 1 < len(starts) and starts[k + 1][0] <= m.start():
            k += 1
        words.append((m, float(starts[k][1]) * duration * WHISPER_RATE / len(speech)))

    # Whisper counts a pause as part of the word after it: skip to the sound.
    loud = _loud_frames(audio, sample_rate)
    result = []
    for i, (m, start) in enumerate(words):
        end = words[i + 1][1] if i + 1 < len(words) else duration
        sound = np.flatnonzero(loud[int(start * 100) : int(end * 100)])
        if len(sound) and sound[0] > 0:
            start = int(start * 100) / 100 + sound[0] / 100
        result.append((_utf16(text[: m.start()]), _utf16(text[: m.end()]), round(1000 * start)))
    return result


def _loud_frames(audio: np.ndarray, sample_rate: int) -> np.ndarray:
    """For each 10 ms of audio, whether it is within 40 dB of the loudest."""
    frame = sample_rate // 100
    frames = audio[: len(audio) // frame * frame].reshape(-1, frame)
    energy = np.mean(frames**2, axis=1)
    return energy > energy.max(initial=0) * 1e-4


def _utf16(s: str) -> int:
    return len(s.encode("utf-16-le")) // 2
