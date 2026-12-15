"use strict";

/* Injected on demand (after Readability.js). Extracts the article, splits it
   into sentences with live-DOM Ranges, and drives highlight + autoscroll.

   Readability parses a CLONE of the document, so its output points at nothing
   live. Strategy: stamp candidate blocks in the live DOM first (the stamps
   survive cloneNode), run Readability on the clone, keep the live blocks whose
   stamps survive in its output, and extract sentence text/Ranges from those
   live elements. Text-matching fallback covers Readability stripping the
   stamp attributes.
*/

(() => {
  if (window.__ttsInjected) return;
  window.__ttsInjected = true;

  const BLOCKS = "p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,dd,dt,td,pre";
  const MAX_CHUNK = 350; // chars per TTS request; long sentences are sub-chunked
  const norm = s => s.replace(/\s+/g, " ").trim();

  let sentenceRanges = []; // sentence index -> live Range

  const port = browser.runtime.connect({ name: "tts-content" });
  port.onDisconnect.addListener(() => {
    // Background went away (extension reload). Allow a future re-injection.
    window.__ttsInjected = false;
    clearHighlight();
  });
  // The back/forward cache would keep this port open after the page is left, and
  // the background page would go on talking to it instead of the new page.
  addEventListener(
    "pagehide",
    () => {
      window.__ttsInjected = false;
      clearHighlight();
      port.disconnect();
    },
    { once: true }
  );

  port.onMessage.addListener(msg => {
    switch (msg.type) {
      case "EXTRACT_ARTICLE":
      case "EXTRACT_SELECTION":
        try {
          const result =
            msg.type === "EXTRACT_SELECTION" ? extractSelection(msg) : extract(msg.from);
          port.postMessage({ type: "EXTRACT_RESULT", ...result });
        } catch (e) {
          port.postMessage({ type: "EXTRACT_RESULT", ok: false, reason: "empty" });
        }
        break;
      case "HIGHLIGHT":
        highlight(msg.i);
        break;
      case "CLEAR_HIGHLIGHT":
        clearHighlight();
        break;
    }
  });

  function allBlocks(root) {
    // Containers and their nested blocks both appear (document order). Each
    // block only contributes its DIRECT text (sentencesForBlock rejects text
    // living inside a nested block), so nothing is read twice and a
    // <li>summary <p>details</p></li> loses neither part.
    return [...root.querySelectorAll(BLOCKS)];
  }

  function findArticleBlocks() {
    if (!isProbablyReaderable(document)) return { ok: false, reason: "not-readerable" };

    const liveBlocks = allBlocks(document);
    liveBlocks.forEach((el, i) => el.setAttribute("data-tts-b", String(i)));
    let article = null;
    try {
      article = new Readability(document.cloneNode(true)).parse();
    } catch {}
    if (!article || !article.content) {
      liveBlocks.forEach(el => el.removeAttribute("data-tts-b"));
      return { ok: false, reason: "empty" };
    }

    const holder = document.createElement("div"); // detached, never inserted
    holder.innerHTML = article.content;

    let blocks = [...holder.querySelectorAll("[data-tts-b]")]
      .map(e => liveBlocks[+e.getAttribute("data-tts-b")])
      .filter(Boolean);

    if (blocks.length === 0) {
      // Fallback: greedy in-order matching on normalized text.
      const wanted = allBlocks(holder).map(e => norm(e.textContent)).filter(t => t.length > 0);
      let cursor = 0;
      for (const text of wanted) {
        for (let j = cursor; j < liveBlocks.length; j++) {
          if (norm(liveBlocks[j].textContent) === text) {
            blocks.push(liveBlocks[j]);
            cursor = j + 1;
            break;
          }
        }
      }
    }

    liveBlocks.forEach(el => el.removeAttribute("data-tts-b"));
    return blocks.length
      ? { ok: true, title: article.title || document.title, blocks }
      : { ok: false, reason: "mapping-failed" };
  }

  function locate(nodes, starts, offsets, pos) {
    // greatest i with starts[i] <= pos
    let lo = 0,
      hi = nodes.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (starts[m] <= pos) lo = m;
      else hi = m - 1;
    }
    return [nodes[lo], Math.min(offsets[lo] + pos - starts[lo], nodes[lo].data.length)];
  }

  function sentencesForBlock(el, kind, seg) {
    const parts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: n => {
        if (!n.data || n.parentElement.closest("script,style,noscript"))
          return NodeFilter.FILTER_REJECT;
        // Only DIRECT text: text whose nearest block ancestor is el itself.
        // Text inside a nested block is that block's own to read.
        if (n.parentElement.closest(BLOCKS) !== el) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let n; (n = walker.nextNode()); ) parts.push({ node: n, start: 0, text: n.data });
    return sentencesForParts(parts, kind, seg);
  }

  /* parts: consecutive pieces of text nodes forming one paragraph, as
     { node, start, text } where `start` is the offset of `text` in the node. */
  function sentencesForParts(parts, kind, seg) {
    const nodes = [],
      starts = [],
      offsets = [];
    let text = "";
    for (const p of parts) {
      starts.push(text.length);
      nodes.push(p.node);
      offsets.push(p.start);
      text += p.text;
    }
    if (!norm(text)) return [];

    const pieces = kind === "heading" ? [{ index: 0, segment: text }] : [...seg.segment(text)];

    const out = [];
    for (const p of pieces) {
      let s = p.index,
        e = p.index + p.segment.length;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      if (s === e) continue;
      const range = new Range();
      const [sn, so] = locate(nodes, starts, offsets, s);
      const [en, eo] = locate(nodes, starts, offsets, e);
      range.setStart(sn, so);
      range.setEnd(en, eo);
      out.push({ text: norm(text.slice(s, e)), range });
    }

    // Merge Intl.Segmenter's false splits (abbreviations like "Dr." / "e.g."):
    // a piece starting lowercase, or following a tiny fragment, joins its
    // predecessor.
    const merged = [];
    for (const s of out) {
      const prev = merged[merged.length - 1];
      if (prev && (/^\p{Ll}/u.test(s.text) || prev.text.length < 4)) {
        prev.text += " " + s.text;
        prev.range.setEnd(s.range.endContainer, s.range.endOffset);
      } else {
        merged.push(s);
      }
    }
    return merged;
  }

  function splitLong(text) {
    const out = [];
    while (text.length > MAX_CHUNK) {
      const win = text.slice(0, MAX_CHUNK);
      let cut = Math.max(
        win.lastIndexOf("; "),
        win.lastIndexOf(", "),
        win.lastIndexOf("— "),
        win.lastIndexOf("– ")
      );
      if (cut < MAX_CHUNK * 0.3) cut = win.lastIndexOf(" ");
      if (cut <= 0) cut = MAX_CHUNK - 1;
      out.push(text.slice(0, cut + 1).trim());
      text = text.slice(cut + 1).trim();
    }
    if (text) out.push(text);
    return out;
  }

  function makeSegmenter() {
    const lang = (document.documentElement.lang || "en").split("-")[0] || "en";
    try {
      return new Intl.Segmenter(lang, { granularity: "sentence" });
    } catch {
      return new Intl.Segmenter("en", { granularity: "sentence" });
    }
  }

  /* blocks: [{ kind, sentences: [{ text, range }] }]. Returns the speakable
     chunks and points sentenceRanges at the matching live text. */
  function buildChunks(blocks) {
    sentenceRanges = [];
    const chunks = [];
    let si = 0;
    for (const { kind, sentences } of blocks) {
      let firstInBlock = true;
      for (const s of sentences) {
        sentenceRanges[si] = s.range;
        let speak = s.text;
        if (kind === "heading" && !/[.!?:]$/.test(speak)) speak += ".";
        splitLong(speak).forEach((part, k) => {
          chunks.push({ i: si, text: part, kind, newBlock: firstInBlock && k === 0 });
        });
        si++;
        firstInBlock = false;
      }
    }
    return chunks;
  }

  function extract(from) {
    if (from && from.inFrame) return { ok: false, reason: "outside-article" };
    const found = findArticleBlocks();
    if (!found.ok) return found;

    const seg = makeSegmenter();
    const chunks = buildChunks(
      found.blocks.map(el => {
        const kind = /^H[1-6]$/.test(el.tagName) ? "heading" : "body";
        return { kind, sentences: sentencesForBlock(el, kind, seg) };
      })
    );
    if (chunks.length === 0) return { ok: false, reason: "empty" };

    const startIndex = from ? findStart(from.targetElementId) : 0;
    if (startIndex < 0) return { ok: false, reason: "outside-article" };
    return { ok: true, title: found.title, sentences: chunks, startIndex };
  }

  /* Index of the sentence under the right-click, or the next one when the
     click hit something unread inside the article (image, ad, gap between
     paragraphs). -1 when it was outside the article. */
  function findStart(targetElementId) {
    let target = browser.menus.getTargetElement(targetElementId);
    while (target && target.getRootNode() instanceof ShadowRoot) target = target.getRootNode().host;
    if (!target || !target.isConnected) return -1;

    const whole = new Range();
    whole.setStart(sentenceRanges[0].startContainer, sentenceRanges[0].startOffset);
    const last = sentenceRanges[sentenceRanges.length - 1];
    whole.setEnd(last.endContainer, last.endOffset);
    const article = whole.commonAncestorContainer;
    if (!article.contains(target) && !target.contains(article)) {
      // Readability drops the headline, but it is an obvious place to start.
      return target.closest("h1") ? 0 : -1;
    }

    // A right-click moves the caret to the clicked text, which is the only
    // trace of the exact position: the menu reports just the element.
    const sel = getSelection();
    if (sel.rangeCount && target.contains(sel.getRangeAt(0).startContainer)) {
      const { startContainer, startOffset } = sel.getRangeAt(0);
      return sentenceAt(startContainer, startOffset);
    }

    const visible = sentenceRanges.findIndex(
      r => r.intersectsNode(target) && r.getBoundingClientRect().bottom > 0
    );
    if (visible >= 0) return visible;
    return sentenceAt(target, 0);
  }

  function sentenceAt(node, offset) {
    // Last match: a list item's range can span the paragraphs nested in it.
    const hit = sentenceRanges.findLastIndex(r => r.comparePoint(node, offset) === 0);
    if (hit >= 0) return hit;
    return sentenceRanges.findIndex(r => r.comparePoint(node, offset) < 0);
  }

  /* Works without Readability: reads whatever text the selection covers,
     grouped into paragraphs by the nearest non-inline ancestor. */
  function extractSelection({ inFrame, fallbackText }) {
    const seg = makeSegmenter();
    const sel = getSelection();
    const field = document.activeElement;
    const inField = !!field && /^(INPUT|TEXTAREA)$/.test(field.tagName);
    const blocks = [];
    if (!inFrame && !inField) {
      for (let k = 0; k < sel.rangeCount; k++) {
        for (const { kind, parts } of selectedParagraphs(sel.getRangeAt(k))) {
          blocks.push({ kind, sentences: sentencesForParts(parts, kind, seg) });
        }
      }
    }
    let chunks = buildChunks(blocks);
    if (chunks.length > 0) {
      sel.collapseToStart(); // the selection colour would cover the highlight
    } else {
      // Form fields, frames and shadow trees: speak the text Firefox reported,
      // with nothing to highlight.
      const node = document.createTextNode(fallbackText);
      const parts = [{ node, start: 0, text: fallbackText }];
      chunks = buildChunks([{ kind: "body", sentences: sentencesForParts(parts, "body", seg) }]);
      sentenceRanges = [];
    }
    if (chunks.length === 0) return { ok: false, reason: "no-selection" };
    return { ok: true, title: document.title, sentences: chunks, startIndex: 0 };
  }

  function selectedParagraphs(range) {
    const paragraphs = [];
    let block = null;
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(
      root.nodeType === Node.TEXT_NODE ? root.parentNode : root,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
    );
    for (let n; (n = walker.nextNode()); ) {
      if (!range.intersectsNode(n)) continue;
      if (n.nodeType === Node.ELEMENT_NODE) {
        // Keep the words on either side of a line break apart.
        const current = paragraphs[paragraphs.length - 1];
        if (n.tagName === "BR" && current) current.parts[current.parts.length - 1].text += "\n";
        continue;
      }
      const start = n === range.startContainer ? range.startOffset : 0;
      const end = n === range.endContainer ? range.endOffset : n.data.length;
      const el = n.parentElement;
      if (start >= end || !el || el.closest("script,style,noscript,textarea")) continue;
      if (!el.checkVisibility({ visibilityProperty: true })) continue;
      if (getComputedStyle(el).userSelect === "none") continue;

      let owner = el;
      while (owner.parentElement && /^(inline|contents|ruby)/.test(getComputedStyle(owner).display))
        owner = owner.parentElement;
      if (owner !== block || paragraphs.length === 0) {
        block = owner;
        const kind = owner.closest("h1,h2,h3,h4,h5,h6") ? "heading" : "body";
        paragraphs.push({ kind, parts: [] });
      }
      paragraphs[paragraphs.length - 1].parts.push({ node: n, start, text: n.data.slice(start, end) });
    }
    return paragraphs;
  }

  function highlight(i) {
    const r = sentenceRanges[i];
    if (!r || r.collapsed) return; // page mutated under us — skip gracefully
    CSS.highlights.set("tts-current", new Highlight(r));
    const rect = r.getBoundingClientRect();
    if (rect.top < 80 || rect.bottom > innerHeight - 80) {
      const el =
        r.startContainer.nodeType === Node.TEXT_NODE
          ? r.startContainer.parentElement
          : r.startContainer;
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  function clearHighlight() {
    try {
      CSS.highlights.delete("tts-current");
    } catch {}
  }
})();
