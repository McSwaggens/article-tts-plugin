"use strict";

/* Playback engine. Lives in the MV2 persistent background page so audio keeps
   playing while the user browses other tabs.

   Chunks arrive from the content script as { i, at, text, kind, newBlock }:
   - i: sentence index (sub-chunks of an oversized sentence share one i, so
     highlighting and skipping operate on whole sentences)
   - at: where the chunk's text starts within its sentence
   - kind: "heading" | "body" (drives inter-chunk pauses)
   - newBlock: true when the chunk starts a new block element (paragraph pause)
*/

const Player = (() => {
  const LRU_MAX = 20;
  const PREFETCH = 3;

  let ctx = null;
  let currentSource = null;
  let session = null; // { id, tabId, title, chunks, pos, totalSentences, opening, context }
  // opening: { pos, chunk } | null, a shortened chunk to play at `pos` because
  // reading starts in the middle of it
  let sessionSeq = 0;
  let playSeq = 0; // bumped by every playChunk/stop; stale invocations bail out
  let status = "idle"; // idle|extracting|loading_model|buffering|playing|paused|error
  let lastError = null; // { code, message } | null
  let userPaused = false;
  let stalled = false; // session has a position but no audio loaded or on its way
  let settings = { model: "drama3", voice: "", speed: 1.0, readCode: false, readTables: false };

  // Wired by main.js.
  let hooks = { onState: () => {}, onServerLost: () => {}, sendToContent: () => {} };

  const cache = new Map(); // key -> { buffer, appliedSpeed, words, speech }, insertion order = LRU
  const inflight = new Map(); // key -> { promise of a cache entry, abort }

  function ensureCtx() {
    if (!ctx) ctx = new AudioContext();
    return ctx;
  }

  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + "_" + s.length;
  }

  // Units the server can only tell apart by what the article is about.
  const AMBIGUOUS = /\d[\s-]?nm\b/i;

  function contextFor(c) {
    return session && AMBIGUOUS.test(c.text) ? session.context : "";
  }

  function chunkKey(c) {
    // Speed is deliberately NOT part of the key: atSpeed() makes up the
    // difference at play time, so a buffer rendered at another speed stays
    // usable and a speed nudge doesn't trash the cache.
    return `${settings.model}|${settings.voice}|${hash(c.text)}|${hash(contextFor(c))}`;
  }

  function setStatus(next, error = null) {
    status = next;
    lastError = error;
    hooks.onState();
  }

  function snapshot() {
    return {
      status,
      error: lastError,
      settings: { ...settings },
      tabId: session ? session.tabId : null,
      title: session ? session.title : null,
      index: session ? session.chunks[session.pos].i + 1 : 0,
      total: session ? session.totalSentences : 0,
    };
  }

  async function getAudio(c) {
    const context = contextFor(c);
    const key = chunkKey(c);
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit); // refresh LRU position
      return hit;
    }
    if (inflight.has(key)) return inflight.get(key).promise;
    const abort = new AbortController();
    const promise = (async () => {
      const { arrayBuffer, appliedSpeed, words } = await ServerClient.speak({
        text: c.text,
        context,
        model: settings.model,
        voice: settings.voice,
        speed: settings.speed,
        signal: abort.signal,
      });
      const buffer = await ensureCtx().decodeAudioData(arrayBuffer);
      const entry = { buffer, appliedSpeed, words, speech: findSpeech(buffer) };
      cache.set(key, entry);
      while (cache.size > LRU_MAX) cache.delete(cache.keys().next().value);
      return entry;
    })();
    const request = { promise, abort };
    inflight.set(key, request);
    try {
      return await promise;
    } finally {
      if (inflight.get(key) === request) inflight.delete(key);
    }
  }

  /* The server makes one clip at a time, so drop requests for sentences that
     won't be heard: they would hold up the ones that will. */
  function cancelAllBut(chunks) {
    const wanted = new Set(chunks.map(chunkKey));
    for (const [key, request] of inflight) {
      if (wanted.has(key)) continue;
      inflight.delete(key);
      request.abort.abort();
    }
  }

  async function getAudioWithRetry(c) {
    try {
      return await getAudio(c);
    } catch (e) {
      if (e.code !== "SYNTH_FAILED") throw e;
      return await getAudio(c); // one retry for a flaky sentence
    }
  }

  function prefetch(from) {
    if (!session) return;
    for (let j = from; j < Math.min(from + PREFETCH, session.chunks.length); j++) {
      getAudio(session.chunks[j]).catch(() => {}); // errors retried at play time
    }
  }

  let wordTimer = null;
  let wordTick = null; // looks for the next word to highlight; idle while paused

  /* Highlight each word as it is heard. `startAt` is when the clip starts on
     the audio clock, which stands still while paused: resume() looks again. */
  function followWords(c, entry, startAt) {
    clearTimeout(wordTimer);
    const rate = settings.speed / entry.appliedSpeed;
    const times = entry.words.map(w => startAt + (w[2] / 1000 - entry.speech.offset) / rate);
    let shown = -1;
    wordTick = () => {
      clearTimeout(wordTimer);
      const heard = ctx.currentTime - (ctx.outputLatency || 0);
      let k = shown;
      while (k + 1 < times.length && times[k + 1] <= heard) k++;
      if (k !== shown) {
        shown = k;
        const [start, end] = entry.words[k];
        hooks.sendToContent({ type: "HIGHLIGHT_WORD", i: c.i, start: c.at + start, end: c.at + end });
      }
      if (k + 1 < times.length && !userPaused) {
        const wait = 1000 * (times[k + 1] - heard);
        wordTimer = setTimeout(wordTick, Math.min(100, Math.max(10, wait)));
      }
    };
    wordTick();
  }

  function stopCurrent() {
    clearTimeout(wordTimer);
    wordTick = null;
    if (currentSource) {
      currentSource.onended = null;
      try {
        currentSource.stop();
      } catch {}
      currentSource = null;
    }
  }

  // Clips come with varying silence around the speech, so find
  // where speech starts and ends and let pauseBetween alone decide the gaps.
  function findSpeech(buffer) {
    const data = buffer.getChannelData(0);
    const win = Math.max(1, Math.round(buffer.sampleRate / 100)); // 10 ms
    const energy = [];
    let peak = 0;
    for (let i = 0; i < data.length; i += win) {
      const end = Math.min(i + win, data.length);
      let sum = 0;
      for (let j = i; j < end; j++) sum += data[j] * data[j];
      energy.push(sum / (end - i));
      peak = Math.max(peak, energy[energy.length - 1]);
    }
    if (!peak) return { offset: 0, duration: buffer.duration };
    const floor = peak * 1e-5; // -50 dB: keeps soft sounds such as "f" and "h"
    const first = energy.findIndex(e => e > floor);
    const last = energy.findLastIndex(e => e > floor);
    const pad = 0.02;
    const offset = Math.max(0, (first * win) / buffer.sampleRate - pad);
    const end = Math.min(buffer.duration, ((last + 1) * win) / buffer.sampleRate + pad);
    return { offset, duration: end - offset };
  }

  // The clip's speech at the chosen speed and its original pitch.
  function atSpeed(entry) {
    const rate = settings.speed / entry.appliedSpeed;
    if (Math.abs(rate - 1) < 0.01) return { buffer: entry.buffer, ...entry.speech };
    if (!entry.stretched || entry.stretched.rate !== rate) {
      const { sampleRate } = entry.buffer;
      const start = Math.floor(entry.speech.offset * sampleRate);
      const end = start + Math.ceil(entry.speech.duration * sampleRate);
      const samples = timeStretch(entry.buffer.getChannelData(0).subarray(start, end), sampleRate, rate);
      const buffer = ensureCtx().createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples, 0);
      entry.stretched = { rate, buffer };
    }
    const { buffer } = entry.stretched;
    return { buffer, offset: 0, duration: buffer.duration };
  }

  // Silence between two consecutive chunks, in seconds at 1x speed.
  function pauseBetween(prev, next) {
    if (next.i === prev.i) return 0.1; // one long sentence split into parts
    if (next.kind === "heading") return 0.8;
    if (next.newBlock) return 0.65;
    return 0.35;
  }

  // prevEnd: { chunk, time } when continuing from the previous chunk; null when
  // the user pressed play or skipped, which should respond at once.
  async function playChunk(pos, prevEnd = null) {
    const mySession = session;
    const myPlay = ++playSeq;
    const isCurrent = () => session === mySession && playSeq === myPlay;
    mySession.pos = pos;
    stalled = false;
    if (mySession.opening && mySession.opening.pos !== pos) mySession.opening = null;
    const c = mySession.opening ? mySession.opening.chunk : mySession.chunks[pos];
    if (status !== "loading_model") setStatus("buffering");
    cancelAllBut([c, ...mySession.chunks.slice(pos + 1, pos + 1 + PREFETCH)]);

    let entry;
    try {
      entry = await getAudioWithRetry(c);
    } catch (e) {
      if (!isCurrent()) return;
      if (e.code === "SERVER_LOST") {
        // Keep the session and position so play/Retry can resume in place.
        stopCurrent();
        stalled = true;
        hooks.onServerLost();
        setStatus("error", { code: "SERVER_LOST", message: "TTS server stopped responding." });
        return;
      }
      if (e.code === "MODEL_UNAVAILABLE") {
        // Every other sentence would fail too: keep the position for a retry.
        stopCurrent();
        stalled = true;
        setStatus("error", { code: e.code, message: e.message });
        return;
      }
      // Persistent synthesis failure: skip this sentence, keep reading.
      if (pos + 1 < mySession.chunks.length) return playChunk(pos + 1, prevEnd);
      return stopSession();
    }
    if (!isCurrent()) return;

    const src = ensureCtx().createBufferSource();
    const clip = atSpeed(entry);
    src.buffer = clip.buffer;
    src.connect(ctx.destination);
    src.onended = () => {
      if (src !== currentSource) return;
      currentSource = null;
      if (session && session.pos + 1 < session.chunks.length)
        playChunk(session.pos + 1, { chunk: c, time: ctx.currentTime });
      else stopSession();
    };
    stopCurrent();
    currentSource = src;
    if (!userPaused && ctx.state === "suspended") ctx.resume();
    if (userPaused && ctx.state === "running") ctx.suspend(); // paused while buffering
    // Time already spent waiting for audio counts towards the pause.
    const startAt = prevEnd
      ? prevEnd.time + pauseBetween(prevEnd.chunk, c) / settings.speed
      : 0;
    const startsAt = Math.max(ctx.currentTime, startAt);
    const highlight = () => {
      hooks.sendToContent({ type: "HIGHLIGHT", i: c.i });
      followWords(c, entry, startsAt);
    };
    if (startAt > ctx.currentTime) {
      // A silent cue on the audio clock, so pausing holds the highlight too.
      const cue = new ConstantSourceNode(ctx, { offset: 0 });
      cue.connect(ctx.destination);
      cue.onended = () => {
        if (src === currentSource) highlight(); // not skipped or stopped meanwhile
      };
      cue.start();
      cue.stop(startAt);
    } else highlight();
    src.start(startsAt, clip.offset, clip.duration);
    setStatus(userPaused ? "paused" : "playing");
    prefetch(pos + 1);
  }

  function firstChunkOf(sentenceIdx) {
    return session.chunks.findIndex(c => c.i === sentenceIdx);
  }

  function stopSession() {
    ++playSeq; // invalidate any playChunk still awaiting audio
    stopCurrent();
    cancelAllBut([]);
    if (session) hooks.sendToContent({ type: "CLEAR_HIGHLIGHT" });
    session = null;
    stalled = false;
    userPaused = false;
    if (ctx && ctx.state === "suspended") ctx.resume(); // leave ctx ready for next session
    setStatus("idle");
  }

  return {
    setHooks(h) {
      hooks = h;
    },
    snapshot,
    getSettings: () => ({ ...settings }),

    async loadSettings() {
      const stored = await browser.storage.local.get([
        "model",
        "voice",
        "speed",
        "readCode",
        "readTables",
      ]);
      if (stored.model) settings.model = stored.model;
      if (stored.voice) settings.voice = stored.voice;
      if (stored.speed) settings.speed = stored.speed;
      settings.readCode = !!stored.readCode;
      settings.readTables = !!stored.readTables;
    },

    applyDefaults(voicesPayload) {
      // Fill unset voice from the server's default for the selected model.
      const m =
        voicesPayload.models.find(x => x.id === settings.model) ||
        voicesPayload.models.find(x => x.id === voicesPayload.default_model);
      if (m) {
        settings.model = m.id;
        if (!settings.voice || !m.voices.some(v => v.id === settings.voice)) {
          settings.voice = m.default_voice;
        }
      }
    },

    async start({ tabId, title, chunks, modelLoaded, startIndex = 0, opening = null }) {
      stopSession();
      const totalSentences = chunks.length ? chunks[chunks.length - 1].i + 1 : 0;
      const context = [title, ...chunks.map(x => x.text)].join(" ").slice(0, 20000);
      session = { id: ++sessionSeq, tabId, title, chunks, pos: 0, totalSentences, opening, context };
      userPaused = false;
      if (!modelLoaded) {
        setStatus("loading_model");
        ServerClient.warmup(settings.model);
      }
      await playChunk(opening ? opening.pos : Math.max(0, firstChunkOf(startIndex)));
    },

    /* Silences the current session but keeps its position, so a page that
       turns out to be unreadable doesn't cost the user their place. */
    markExtracting() {
      ++playSeq;
      stopCurrent();
      stalled = !!session;
      setStatus("extracting");
    },

    cancelExtracting() {
      ++playSeq;
      stopCurrent();
      stalled = !!session;
      if (session) userPaused = true;
      setStatus(session ? "paused" : "idle");
    },

    pause() {
      if (!session) return;
      userPaused = true;
      ensureCtx().suspend(); // create-if-missing so pause-while-buffering sticks
      setStatus("paused");
    },

    resume(modelLoaded = true) {
      if (!session) return;
      userPaused = false;
      if (ctx) ctx.resume();
      if (stalled) {
        if (!modelLoaded) {
          setStatus("loading_model"); // e.g. the server was restarted
          ServerClient.warmup(settings.model);
        }
        playChunk(session.pos);
        return;
      }
      if (wordTick) wordTick();
      setStatus("playing");
    },

    stop: stopSession,

    skip(delta) {
      if (!session) return;
      const { chunks, pos } = session;
      const curI = chunks[pos].i;
      let target;
      if (delta > 0) {
        target = chunks.findIndex((c, j) => j > pos && c.i !== curI);
        if (target < 0) return stopSession();
      } else {
        let prevI = -1;
        for (let j = pos - 1; j >= 0; j--)
          if (chunks[j].i !== curI) {
            prevI = chunks[j].i;
            break;
          }
        target = firstChunkOf(prevI < 0 ? curI : prevI);
      }
      stopCurrent();
      session.opening = null;
      playChunk(target);
    },

    async setSpeed(speed) {
      settings.speed = Math.min(3, Math.max(0.5, speed));
      await browser.storage.local.set({ speed: settings.speed });
      if (session && status !== "extracting") {
        // Restart the current sentence so the new speed applies immediately
        // (usually a cache hit, since speed isn't part of the cache key).
        const { opening, chunks, pos } = session;
        const target = opening ? opening.pos : firstChunkOf(chunks[pos].i);
        stopCurrent();
        playChunk(target);
      } else {
        hooks.onState();
      }
    },

    async setVoice(model, voice) {
      settings.model = model;
      settings.voice = voice;
      await browser.storage.local.set({ model, voice });
      ServerClient.warmup(model); // load while the current sentence finishes
      hooks.onState(); // takes effect from the next fetched sentence
    },

    async setAlsoRead(readCode, readTables) {
      // Used by the next extraction; the article being read is left alone.
      settings.readCode = readCode;
      settings.readTables = readTables;
      await browser.storage.local.set({ readCode, readTables });
      hooks.onState();
    },

    /* The server answers (again) after an error: wait, paused, at the saved
       sentence. Audio only restarts when the user asks for it. */
    serverBack() {
      if (!session || status !== "error") return;
      userPaused = true;
      setStatus("paused");
    },

    tabClosed(tabId) {
      if (session && session.tabId === tabId) {
        ++playSeq;
        session = null; // content port is already gone; no CLEAR_HIGHLIGHT possible
        stopCurrent();
        cancelAllBut([]);
        stalled = false;
        userPaused = false;
        setStatus("idle", { code: "PAGE_GONE", message: "Page was closed or navigated." });
      }
    },
  };
})();
