"use strict";

/* Injected by the background page to report a failure when no popup is open.
   Separate from reader.js so it also works when that one can't run. */

var __ttsToast = message => {
  document.getElementById("tts-toast")?.remove();
  const host = document.createElement("div");
  host.id = "tts-toast";
  host.setAttribute("role", "alert");
  host.style.cssText =
    "all: initial; position: fixed; top: 16px; right: 16px; z-index: 2147483647;";
  const box = document.createElement("div");
  box.textContent = message;
  box.style.cssText =
    "max-width: 320px; padding: 10px 14px; border-radius: 8px; background: #2b2a33;" +
    "color: #fbfbfe; font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 2px 12px rgba(0,0,0,.4);";
  host.attachShadow({ mode: "closed" }).append(box); // keeps page styles out
  document.documentElement.append(host);
  setTimeout(() => host.remove(), 6000);
};
