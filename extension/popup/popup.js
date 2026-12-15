"use strict";

/* Pure renderer of STATE snapshots pushed by the background page. */

const $ = id => document.getElementById(id);
const port = browser.runtime.connect({ name: "tts-popup" });

let state = null;
let activeTabId = null;

browser.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  activeTabId = tab ? tab.id : null;
  if (state) render();
});

port.onMessage.addListener(msg => {
  if (msg.type === "STATE") {
    state = msg;
    render();
  } else if (msg.type === "RETRY_RESULT") {
    showRetryResult(msg.ok);
  } else if (msg.type === "MODEL_STATUS" && state) {
    state.modelStatus = msg.modelStatus;
    if (state.serverOk) renderStatus(state);
  }
});

const STATUS_TEXT = {
  idle: "Ready",
  extracting: "Finding article…",
  loading_model: "Loading voice model…",
  buffering: "Buffering…",
  playing: "Playing",
  paused: "Paused",
  error: "Error",
};

function formatBytes(n) {
  return n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : Math.round(n / 1e6) + " MB";
}

function modelNote({ phase, download }, status) {
  if (phase === "loading") return "Loading voice model…";
  if (phase === "missing" && status === "idle") return "The first play downloads this voice's model.";
  if (phase !== "downloading") return "";
  const done = download.downloaded_bytes;
  const total = download.total_bytes;
  if (total) {
    const percent = Math.floor((100 * done) / total);
    return `Downloading voice model: ${formatBytes(done)} of ${formatBytes(total)} (${percent}%)`;
  }
  return "Downloading voice model" + (done ? `: ${formatBytes(done)} so far` : "…");
}

/* Playback status, voice model progress and errors. */
function renderStatus(s) {
  const m = s.modelStatus;
  const note = modelNote(m, s.status);
  // While playback waits for the model, the note is the status.
  const waiting = s.status === "loading_model";
  $("status").textContent =
    waiting && note
      ? note
      : (STATUS_TEXT[s.status] || s.status) +
        (s.total && s.status !== "extracting" ? ` · sentence ${s.index} of ${s.total}` : "");
  $("model-note").hidden = waiting || !note;
  $("model-note").textContent = note;

  const bar = $("model-progress");
  bar.hidden = m.phase !== "downloading";
  if (m.phase === "downloading" && m.download.total_bytes) {
    bar.max = m.download.total_bytes;
    bar.value = m.download.downloaded_bytes;
  } else {
    bar.removeAttribute("value"); // indeterminate
  }

  const modelError = waiting ? null : m.error; // a retry is already under way
  const error = s.error || modelError;
  const lost = !!s.error && s.error.code === "SERVER_LOST"; // the server-down panel covers it
  $("error").hidden = !error || lost;
  if (error) {
    const retryHint = modelError && error.message === modelError.message ? " Press ▶ to try again." : "";
    $("error").textContent = (error.message || error.code) + retryHint;
  }
}

function render() {
  const s = state;
  $("connecting").hidden = true;
  $("server-down").hidden = s.serverOk;
  // A session outlives the server: keep its controls next to the panel.
  const hasSession = s.total > 0;
  $("main").hidden = !s.serverOk && !hasSession;
  const lost = !!s.error && s.error.code === "SERVER_LOST";
  $("saved-place").hidden = !lost;
  if (lost) $("saved-place").textContent = `Your place is saved at sentence ${s.index} of ${s.total}.`;
  if ($("main").hidden) return;

  const extracting = s.status === "extracting";
  const busy = s.status === "playing" || s.status === "buffering" || s.status === "loading_model";
  $("other-tab").hidden = !hasSession || activeTabId == null || s.tabId === activeTabId;
  $("read-here").disabled = extracting || !s.serverOk;
  $("playpause").disabled = extracting;
  $("playpause").classList.toggle("busy", busy);
  $("playpause").title = busy ? "Pause" : "Play";
  $("playpause").setAttribute("aria-label", $("playpause").title);
  $("title").textContent = s.title || "";
  $("title").title = s.title || ""; // the full text when it is cut off
  $("position").hidden = !hasSession;
  if (hasSession) $("position-fill").style.width = `${(100 * s.index) / s.total}%`;
  renderStatus(s);
  $("preload").checked = s.preloadEnabled;

  for (const id of ["back", "fwd", "stop"]) $(id).disabled = !hasSession || extracting;

  renderVoices(s);
  renderSpeed(s.settings.speed);

  $("read-code").checked = s.settings.readCode;
  $("read-tables").checked = s.settings.readTables;
}

const MODEL_LABELS = {
  qwen3: "Qwen3-TTS (best prosody)",
  kokoro: "Kokoro (fastest)",
  drama3: "Drama 3 (best with technical names)",
};

function renderVoices(s) {
  const sel = $("voice");
  const want = s.settings.model + "|" + s.settings.voice;
  if (sel.dataset.rendered === JSON.stringify(s.voices) && sel.value === want) return;
  sel.textContent = "";
  if (!s.voices) return;
  for (const m of s.voices.models) {
    const group = document.createElement("optgroup");
    group.label = MODEL_LABELS[m.id] || m.id;
    for (const v of m.voices) {
      const opt = document.createElement("option");
      opt.value = m.id + "|" + v.id;
      opt.textContent = v.label;
      group.appendChild(opt);
    }
    sel.appendChild(group);
  }
  sel.value = want;
  sel.dataset.rendered = JSON.stringify(s.voices);
}

const SPEEDS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

function renderSpeed(speed) {
  const sel = $("speed");
  if (sel.value !== "" && Number(sel.value) === speed) return;
  // Keep a speed saved by the old slider, e.g. 1.35, as an extra choice.
  const speeds = SPEEDS.includes(speed) ? SPEEDS : [...SPEEDS, speed].sort((a, b) => a - b);
  sel.replaceChildren(
    ...speeds.map(v => new Option(v === 1 ? "1× (normal)" : `${v}×`, v, false, v === speed))
  );
}

$("playpause").addEventListener("click", () => {
  if (!state) return;
  if (state.status === "playing" || state.status === "buffering" || state.status === "loading_model") {
    port.postMessage({ type: "CMD_PAUSE" });
  } else if (state.total) {
    // Paused, or stopped by a lost server: continue from the saved sentence.
    port.postMessage({ type: "CMD_RESUME" });
  } else {
    port.postMessage({ type: "CMD_PLAY", tabId: activeTabId });
  }
});
$("stop").addEventListener("click", () => port.postMessage({ type: "CMD_STOP" }));
$("back").addEventListener("click", () => port.postMessage({ type: "CMD_SKIP", delta: -1 }));
$("fwd").addEventListener("click", () => port.postMessage({ type: "CMD_SKIP", delta: 1 }));

$("speed").addEventListener("change", () => {
  port.postMessage({ type: "CMD_SET_SPEED", speed: parseFloat($("speed").value) });
});

$("voice").addEventListener("change", () => {
  const [model, voice] = $("voice").value.split("|");
  port.postMessage({ type: "CMD_SET_VOICE", model, voice });
});

$("read-here").addEventListener("click", () => {
  port.postMessage({ type: "CMD_PLAY", tabId: activeTabId });
});

$("goto-tab").addEventListener("click", async () => {
  const tab = await browser.tabs.get(state.tabId).catch(() => null);
  if (!tab) return;
  // Issued together: focusing another window can close this popup mid-way.
  await Promise.allSettled([
    browser.tabs.update(tab.id, { active: true }),
    browser.windows.update(tab.windowId, { focused: true }),
  ]);
  window.close();
});

let copyTimer = null;
$("copy").addEventListener("click", async () => {
  let label = "Copied";
  try {
    await navigator.clipboard.writeText($("start-cmd").textContent);
  } catch {
    getSelection().selectAllChildren($("start-cmd"));
    label = "Press ⌘C";
  }
  $("copy").textContent = label;
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => ($("copy").textContent = "Copy"), 1500);
});

const RETRY_MIN_MS = 400; // a refused connection fails instantly; keep "Checking…" visible
let retryStarted = 0;

$("retry").addEventListener("click", () => {
  retryStarted = Date.now();
  $("retry").disabled = true;
  $("retry-note").textContent = "Checking…";
  port.postMessage({ type: "CMD_RETRY" });
});

function showRetryResult(ok) {
  setTimeout(() => {
    $("retry").disabled = false;
    $("retry-note").textContent = ok
      ? "Reconnects automatically while this popup is open."
      : "Still can't reach the server. Checking again automatically.";
  }, Math.max(0, retryStarted + RETRY_MIN_MS - Date.now()));
}

$("preload").addEventListener("change", () => {
  port.postMessage({ type: "CMD_SET_PRELOAD", enabled: $("preload").checked });
});

for (const id of ["read-code", "read-tables"]) {
  $(id).addEventListener("change", () => {
    port.postMessage({
      type: "CMD_SET_ALSO_READ",
      readCode: $("read-code").checked,
      readTables: $("read-tables").checked,
    });
  });
}
