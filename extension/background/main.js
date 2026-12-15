"use strict";

/* Message router: popup port, content port, on-demand injection, tab lifecycle. */

const popupPorts = new Set();
const contentPorts = new Map(); // tabId -> live "tts-content" port (all injected tabs)
let contentPort = null; // port of the tab currently being read
let contentTabId = null;
let starting = false; // guards against concurrent CMD_PLAY during inject/extract
let voicesPayload = null; // cached GET /voices result
let serverOk = false;
let healthLoaded = []; // model ids currently resident on the server
let lastHealth = null; // last GET /health result
let preloadEnabled = true; // setting: load the selected model when the popup opens
let preloadPending = false; // a popup opened and its preload hasn't been decided yet
let modelPollTimer = null;

const MODEL_POLL_MS = 1000;

/* What the server says about the selected model: { phase, download, error }.
   phase: loaded|downloading|loading|failed|cached|missing, or unknown when the
   server is down or too old to report it. */
function modelStatus() {
  const id = Player.getSettings().model;
  const h = lastHealth;
  const status = { phase: "unknown", download: null, error: null };
  if (!h) return status;
  if (h.loaded.includes(id)) status.phase = "loaded";
  else if (h.downloads && h.downloads[id]) {
    status.phase = "downloading";
    status.download = h.downloads[id];
  } else if (h.loading.includes(id)) status.phase = "loading";
  else if (h.errors && h.errors[id]) {
    status.phase = "failed";
    status.error = h.errors[id];
  } else if (h.cached) status.phase = h.cached.includes(id) ? "cached" : "missing";
  return status;
}

function setHealth(health) {
  lastHealth = health;
  serverOk = !!health;
  healthLoaded = health ? health.loaded : [];
}

/* Follow the selected model while a popup is open and it isn't loaded yet. */
function scheduleModelPoll() {
  if (modelPollTimer || !serverOk || !popupPorts.size) return;
  if (modelStatus().phase === "loaded") return;
  modelPollTimer = setTimeout(async () => {
    // Importing the model code can briefly stall the server, so wait longer
    // than usual before calling it down.
    const health = await ServerClient.health(5000);
    modelPollTimer = null;
    if (!health) {
      refreshServerInfo();
      return;
    }
    setHealth(health);
    // Not a full STATE: that would clear a one-off error the popup is showing.
    for (const port of popupPorts) {
      try {
        port.postMessage({ type: "MODEL_STATUS", modelStatus: modelStatus() });
      } catch {}
    }
    scheduleModelPoll();
  }, MODEL_POLL_MS);
}

/* Once per popup opening: load the selected model ahead of the first play, but
   never start a download that the user didn't ask for. */
async function maybePreload() {
  if (!preloadPending || !serverOk) return;
  preloadPending = false;
  if (!preloadEnabled) return;
  const { model } = Player.getSettings();
  const { loaded, loading, cached } = lastHealth;
  if (!cached || !cached.includes(model)) return;
  if (loaded.includes(model) || loading.includes(model)) return;
  await ServerClient.warmup(model);
  refreshServerInfo();
}

function pushState() {
  const msg = {
    type: "STATE",
    ...Player.snapshot(),
    serverOk,
    voices: voicesPayload,
    modelStatus: modelStatus(),
    preloadEnabled,
  };
  for (const port of popupPorts) {
    try {
      port.postMessage(msg);
    } catch {}
  }
}

async function refreshServerInfo() {
  const health = await ServerClient.health();
  setHealth(health);
  if (serverOk && !voicesPayload) {
    voicesPayload = await ServerClient.voices();
    if (voicesPayload) Player.applyDefaults(voicesPayload);
  }
  pushState();
  scheduleModelPoll();
  maybePreload();
}

Player.setHooks({
  onState: pushState,
  sendToContent(msg) {
    if (contentPort) {
      try {
        contentPort.postMessage(msg);
      } catch {}
    }
  },
});

async function ensureInjected(tabId) {
  const [already] = await browser.tabs.executeScript(tabId, {
    code: "!!window.__ttsInjected",
  });
  if (already) return;
  for (const file of [
    "/vendor/Readability-readerable.js",
    "/vendor/Readability.js",
    "/content/reader.js",
  ]) {
    await browser.tabs.executeScript(tabId, { file, runAt: "document_idle" });
  }
  await browser.tabs.insertCSS(tabId, { file: "/content/highlight.css" });
}

function waitForContentPort(tabId, timeoutMs = 4000) {
  const existing = contentPorts.get(tabId);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      browser.runtime.onConnect.removeListener(onConnect);
      reject(new Error("content script did not connect"));
    }, timeoutMs);
    function onConnect(port) {
      if (port.name === "tts-content" && port.sender.tab && port.sender.tab.id === tabId) {
        clearTimeout(timer);
        browser.runtime.onConnect.removeListener(onConnect);
        resolve(port);
      }
    }
    browser.runtime.onConnect.addListener(onConnect);
  });
}

function requestExtraction(port, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("extraction timed out"));
    }, timeoutMs);
    function onMsg(msg) {
      if (msg.type === "EXTRACT_RESULT") {
        cleanup();
        resolve(msg);
      }
    }
    function onDisc() {
      cleanup();
      reject(new Error("page went away during extraction"));
    }
    function cleanup() {
      clearTimeout(timer);
      port.onMessage.removeListener(onMsg);
      port.onDisconnect.removeListener(onDisc);
    }
    port.onMessage.addListener(onMsg);
    port.onDisconnect.addListener(onDisc);
    port.postMessage({ type: "EXTRACT_ARTICLE" });
  });
}

async function startReading(tabId) {
  if (starting) return;
  starting = true;
  try {
    await startReadingInner(tabId);
  } finally {
    starting = false;
  }
}

async function startReadingInner(tabId) {
  Player.stop();
  await refreshServerInfo();
  if (!serverOk) return; // popup renders the server-down panel from STATE
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab && tab.url && tab.url.startsWith("about:reader")) {
    pushError(
      "READER_VIEW",
      "Firefox blocks extensions in Reader View. Exit Reader View (the X in the page's left toolbar), then press play — this extension does its own article extraction."
    );
    return;
  }
  Player.markExtracting();
  try {
    const portPromise = waitForContentPort(tabId);
    portPromise.catch(() => {}); // avoid unhandled rejection if injection throws first
    await ensureInjected(tabId);
    const port = await portPromise;
    if (contentPort && contentPort !== port) {
      try {
        contentPort.postMessage({ type: "CLEAR_HIGHLIGHT" });
      } catch {}
    }
    contentPort = port;
    contentTabId = tabId;

    const result = await requestExtraction(port);
    if (!result.ok) {
      Player.stop();
      pushState();
      const codes = { "not-readerable": "NOT_READERABLE", empty: "NOT_READERABLE", "mapping-failed": "NOT_READERABLE" };
      pushError(codes[result.reason] || "NOT_READERABLE", "Couldn't find an article on this page.");
      return;
    }
    const settings = Player.getSettings();
    await Player.start({
      tabId,
      title: result.title,
      chunks: result.sentences,
      modelLoaded: healthLoaded.includes(settings.model),
    });
  } catch (e) {
    Player.stop();
    pushError("INJECT_FAILED", "Can't read this page (extension pages and PDFs are not supported).");
  }
}

let transientError = null;
function pushError(code, message) {
  transientError = { code, message };
  const msg = { type: "STATE", ...Player.snapshot(), serverOk, voices: voicesPayload, modelStatus: modelStatus(), preloadEnabled, error: transientError };
  for (const port of popupPorts) {
    try {
      port.postMessage(msg);
    } catch {}
  }
  transientError = null;
}

browser.runtime.onConnect.addListener(port => {
  if (port.name === "tts-popup") {
    popupPorts.add(port);
    port.onDisconnect.addListener(() => popupPorts.delete(port));
    port.onMessage.addListener(async msg => {
      switch (msg.type) {
        case "CMD_PLAY":
          if (Player.snapshot().status === "paused" && msg.tabId === contentTabId) Player.resume();
          else if (msg.tabId === contentTabId && Player.retry()) refreshServerInfo();
          else startReading(msg.tabId);
          break;
        case "CMD_PAUSE":
          Player.pause();
          break;
        case "CMD_RESUME":
          Player.resume();
          break;
        case "CMD_STOP":
          Player.stop();
          break;
        case "CMD_SKIP":
          Player.skip(msg.delta);
          break;
        case "CMD_SET_SPEED":
          Player.setSpeed(msg.speed);
          break;
        case "CMD_SET_VOICE":
          await Player.setVoice(msg.model, msg.voice);
          refreshServerInfo();
          break;
        case "CMD_SET_PRELOAD":
          preloadEnabled = msg.enabled;
          await browser.storage.local.set({ preload: preloadEnabled });
          preloadPending = preloadEnabled;
          refreshServerInfo();
          break;
        case "CMD_REFRESH_VOICES":
          voicesPayload = null;
          Player.retry(); // resumes in place after a SERVER_LOST
          refreshServerInfo();
          break;
      }
    });
    // First STATE reaches the popup once the health check resolves (≤1.5 s);
    // the popup shows "Checking TTS server…" until then.
    preloadPending = true;
    settingsReady.then(refreshServerInfo);
  } else if (port.name === "tts-content") {
    const tabId = port.sender.tab ? port.sender.tab.id : null;
    if (tabId != null) contentPorts.set(tabId, port);
    port.onDisconnect.addListener(() => {
      if (tabId != null && contentPorts.get(tabId) === port) contentPorts.delete(tabId);
      if (port === contentPort) {
        contentPort = null;
        contentTabId = null;
        Player.tabClosed(tabId);
      }
    });
  }
});

browser.tabs.onRemoved.addListener(tabId => Player.tabClosed(tabId));

const settingsReady = (async () => {
  await Player.loadSettings();
  const { preload } = await browser.storage.local.get("preload");
  if (preload !== undefined) preloadEnabled = preload;
})();
settingsReady.then(refreshServerInfo);
