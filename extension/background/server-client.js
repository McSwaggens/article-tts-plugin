"use strict";

/* Thin fetch wrappers around the local TTS server. Runs in the background
   page, which holds the http://127.0.0.1/* host permission. */

const DEFAULT_SERVER_URL = "http://127.0.0.1:8765";

const ServerClient = {
  async baseUrl() {
    const { serverUrl } = await browser.storage.local.get("serverUrl");
    return (serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  },

  async _getJson(path, timeoutMs) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const res = await fetch((await this.baseUrl()) + path, { signal: ctrl.signal });
      clearTimeout(timer);
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  },

  health(timeoutMs = 1500) {
    return this._getJson("/health", timeoutMs);
  },

  voices(timeoutMs = 3000) {
    return this._getJson("/voices", timeoutMs);
  },

  async warmup(model) {
    try {
      await fetch((await this.baseUrl()) + "/warmup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, words: true }),
      });
    } catch {
      /* best effort */
    }
  },

  /* Resolves to { arrayBuffer, appliedSpeed, words }. words is a list of
     [start, end, ms]: offsets into the text and when that word starts. It is
     empty if the server has no timings (yet). Throws Error with .code:
     "SERVER_LOST" (network), "MODEL_UNAVAILABLE" (weights couldn't be downloaded
     or loaded; .message says why) "SYNTH_FAILED" (other HTTP error) or "ABORTED" (by `signal`). */
  async speak({ text, context, model, voice, speed, signal }) {
    let res;
    try {
      res = await fetch((await this.baseUrl()) + "/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, context, model, voice, speed, words: true }),
        signal,
      });
    } catch (e) {
      const err = new Error("TTS server unreachable");
      err.code = signal.aborted ? "ABORTED" : "SERVER_LOST";
      throw err;
    }
    if (res.status === 503) {
      const { detail } = await res.json().catch(() => ({}));
      const err = new Error((detail && detail.message) || "The voice model is unavailable.");
      err.code = "MODEL_UNAVAILABLE";
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`synthesis failed (HTTP ${res.status})`);
      err.code = "SYNTH_FAILED";
      err.status = res.status;
      throw err;
    }
    const appliedSpeed = parseFloat(res.headers.get("X-Applied-Speed") || "1") || 1;
    let words = [];
    try {
      words = JSON.parse(res.headers.get("X-Words") || "[]");
    } catch {}
    try {
      return { arrayBuffer: await res.arrayBuffer(), appliedSpeed, words };
    } catch (e) {
      // Connection dropped mid-response: not a bad sentence, so don't skip it.
      const err = new Error("TTS server connection dropped");
      err.code = signal.aborted ? "ABORTED" : "SERVER_LOST";
      throw err;
    }
  },
};
