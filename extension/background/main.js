"use strict";

/* Message router: popup port, content port, context menu, keyboard commands,
   on-demand injection, tab lifecycle. */

const popupPorts = new Set();
const contentPorts = new Map(); // tabId -> live "tts-content" port (all injected tabs)
let contentPort = null; // port of the tab currently being read
let starting = false; // guards against concurrent CMD_PLAY during inject/extract
let voicesPayload = null; // cached GET /voices result
let serverOk = false;
let healthLoaded = []; // model ids currently resident on the server
let pollTimer = null; // pending reconnect check; only while a popup is open

const RECONNECT_POLL_MS = 2000;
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

let reportedError = null; // last playback error shown by notify()

function pushState() {
  const { status, error } = Player.snapshot();
  if (status !== "error") {
    reportedError = null;
  } else if (!popupPorts.size && reportedError !== error) {
    reportedError = error;
    notify(Player.snapshot().tabId, error.message);
  }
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
  const reconnected = !!health && !serverOk;
  setHealth(health);
  if (reconnected || (serverOk && !voicesPayload)) {
    const voices = await ServerClient.voices();
    if (voices) {
      voicesPayload = voices;
      Player.applyDefaults(voices);
    }
  }
  if (serverOk) Player.serverBack();
  pushState();
  scheduleReconnectPoll();
  scheduleModelPoll();
  maybePreload();
  return serverOk;
}

function scheduleReconnectPoll() {
  if (pollTimer || serverOk || popupPorts.size === 0) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    if (!serverOk && popupPorts.size > 0) refreshServerInfo();
  }, RECONNECT_POLL_MS);
}

/* Continue the current session from its saved sentence. After a SERVER_LOST
   the server is checked first, so a dead server leaves the place untouched. */
async function resumeReading() {
  if (starting) return;
  if (Player.snapshot().status === "error") {
    if (!(await refreshServerInfo())) return;
    if (Player.snapshot().status !== "paused") return; // stopped or resumed meanwhile
  }
  Player.resume(healthLoaded.includes(Player.getSettings().model));
}

Player.setHooks({
  onState: pushState,
  onServerLost() {
    setHealth(null);
    scheduleReconnectPoll();
  },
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

function requestExtraction(port, request, timeoutMs = 10000) {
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
    if (request.type === "EXTRACT_ARTICLE") {
      const { readCode, readTables } = Player.getSettings();
      request = { ...request, readCode, readTables };
    }
    port.postMessage(request);
  });
}

/* `request` is the extraction message for the content script: the article from
   the top by default, see the context menu handler for the other forms. */
async function startReading(tabId, request = { type: "EXTRACT_ARTICLE" }) {
  if (starting) return;
  starting = true;
  try {
    await startReadingInner(tabId, request);
  } finally {
    starting = false;
  }
}

const EXTRACT_ERRORS = {
  "all-skipped": [
    "ALL_SKIPPED",
    "Only code blocks or tables were found here, and they are being skipped. Tick them under “More options”, then press play.",
  ],
  "outside-article": ["OUTSIDE_ARTICLE", "That spot isn't part of the article. Right-click a sentence in the article text."],
  "no-selection": ["NO_SELECTION", "There is no readable text in the selection."],
};

async function startReadingInner(tabId, request) {
  // An existing session is only replaced once the new page has been extracted;
  // every failure before that keeps the user's place.
  clearNotice();
  await refreshServerInfo();
  if (!serverOk) {
    // An open popup renders the server-down panel from STATE.
    if (!popupPorts.size) notify(tabId, "The TTS server is not running.");
    return;
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (tab && tab.url && tab.url.startsWith("about:reader")) {
    pushError(
      "READER_VIEW",
      "Firefox blocks extensions in Reader View. Exit Reader View (the X in the page's left toolbar), then press play — this extension does its own article extraction.",
      tabId
    );
    return;
  }
  if (tab && tab.url && tab.url.startsWith("about:")) {
    // Injection into these never settles, so don't wait for it to time out.
    pushError("INJECT_FAILED", "Firefox doesn't let extensions read this page.", tabId);
    return;
  }
  Player.markExtracting();
  let port;
  let result;
  try {
    const portPromise = waitForContentPort(tabId);
    portPromise.catch(() => {}); // avoid unhandled rejection if injection throws first
    await ensureInjected(tabId);
    port = await portPromise;
    result = await requestExtraction(port, request);
  } catch (e) {
    Player.cancelExtracting();
    pushError("INJECT_FAILED", "Can't read this page (extension pages and PDFs are not supported).", tabId);
    return;
  }
  if (!result.ok) {
    Player.cancelExtracting();
    const [code, message] = EXTRACT_ERRORS[result.reason] || [
      "NOT_READERABLE",
      "Couldn't find an article on this page.",
    ];
    pushError(code, message, tabId);
    return;
  }

  Player.stop(); // clears the highlight in the previously read tab
  contentPort = port;
  // Not awaited: it settles only once the first sentence is ready, and the
  // user may want to switch to yet another page while a model loads.
  Player.start({
    tabId,
    title: result.title,
    chunks: result.sentences,
    startIndex: result.startIndex,
    opening: result.opening,
    modelLoaded: healthLoaded.includes(Player.getSettings().model),
  }).catch(() => {
    Player.stop();
    pushError("PLAYBACK_FAILED", "Couldn't start playback.", tabId);
  });
}

let transientError = null;
function pushError(code, message, tabId) {
  if (!popupPorts.size) notify(tabId, message);
  transientError = { code, message };
  const msg = { type: "STATE", ...Player.snapshot(), serverOk, voices: voicesPayload, modelStatus: modelStatus(), preloadEnabled, error: transientError };
  for (const port of popupPorts) {
    try {
      port.postMessage(msg);
    } catch {}
  }
  transientError = null;
}

/* Feedback for actions taken without the popup: a badge and tooltip on the
   toolbar button, plus a toast in the page where Firefox lets us inject one. */
async function notify(tabId, message) {
  browser.browserAction.setBadgeBackgroundColor({ color: "#c0392b" });
  browser.browserAction.setBadgeText({ text: "!" });
  browser.browserAction.setTitle({ title: "Read aloud: " + message });
  if (tabId == null) return;
  try {
    await browser.tabs.executeScript(tabId, { file: "/content/toast.js" });
    await browser.tabs.executeScript(tabId, { code: `__ttsToast(${JSON.stringify(message)})` });
  } catch {} // privileged page: the badge has to do
}

function clearNotice() {
  browser.browserAction.setBadgeText({ text: null });
  browser.browserAction.setTitle({ title: null });
}

// A single item, so Firefox shows it directly instead of in a submenu.
browser.menus.create({
  id: "read-aloud",
  title: "Read aloud",
  contexts: ["page", "link", "image", "selection"],
});

function wordCount(text) {
  return text.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
}

browser.menus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  // Extraction runs in the top document only. Frames can still have their
  // selected text read (without highlighting).
  const inFrame = !!info.frameId;
  // One word or a whole link is a starting point, not a passage: on a Mac the
  // right-click itself selects the word or link under the pointer.
  const selected = (info.selectionText || "").replace(/\s+/g, " ").trim();
  const linkText = (info.linkText || "").replace(/\s+/g, " ").trim();
  if (wordCount(selected) > 1 && selected !== linkText) {
    startReading(tab.id, {
      type: "EXTRACT_SELECTION",
      inFrame,
      fallbackText: info.selectionText || "",
    });
    return;
  }
  startReading(tab.id, {
    type: "EXTRACT_ARTICLE",
    from: { inFrame, targetElementId: info.targetElementId },
  });
});

browser.commands.onCommand.addListener(async command => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const { status, total } = Player.snapshot();
  if (starting || !tab) return;
  if (command === "play-pause") {
    if (status === "paused" || status === "error") {
      await resumeReading();
      if (popupPorts.size) return;
      if (Player.snapshot().status === "error") notify(tab.id, "The TTS server is not running. Your place is saved.");
      else clearNotice();
    } else if (total) Player.pause();
    else startReading(tab.id);
    return;
  }
  if (!total) {
    notify(tab.id, "Nothing is being read. Use the play shortcut to start.");
    return;
  }
  Player.skip(command === "next-sentence" ? 1 : -1);
});

browser.runtime.onConnect.addListener(port => {
  if (port.name === "tts-popup") {
    clearNotice();
    popupPorts.add(port);
    port.onDisconnect.addListener(() => {
      popupPorts.delete(port);
      if (popupPorts.size === 0) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    });
    port.onMessage.addListener(async msg => {
      switch (msg.type) {
        case "CMD_PLAY":
          if (Player.snapshot().tabId !== msg.tabId) startReading(msg.tabId);
          else if (["paused", "error"].includes(Player.snapshot().status)) resumeReading();
          break;
        case "CMD_PAUSE":
          Player.pause();
          break;
        case "CMD_RESUME":
          resumeReading();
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
        case "CMD_SET_ALSO_READ":
          Player.setAlsoRead(msg.readCode, msg.readTables);
          break;
        case "CMD_SET_PRELOAD":
          preloadEnabled = msg.enabled;
          await browser.storage.local.set({ preload: preloadEnabled });
          preloadPending = preloadEnabled;
          refreshServerInfo();
          break;
        case "CMD_RETRY":
          // Resumes in place after a SERVER_LOST; otherwise only reconnects.
          if (Player.snapshot().status === "error") await resumeReading();
          else await refreshServerInfo();
          try {
            port.postMessage({ type: "RETRY_RESULT", ok: serverOk });
          } catch {} // popup closed meanwhile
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
