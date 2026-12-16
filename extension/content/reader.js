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
  // Never read aloud. Captions stay in BLOCKS so their text isn't attributed to
  // an enclosing block. The classes cover WordPress captions without <figcaption>.
  const SKIP = "figcaption,.wp-caption-text,.wp-element-caption";
  const MAX_CHUNK = 350; // chars per TTS request; long sentences are sub-chunked
  const BR = "\u2029"; // stands for a <br> in collected text; counts as whitespace
  const norm = s => s.replace(/\s+/g, " ").trim();

  let sentenceRanges = []; // sentence index -> live Range
  const sentenceTexts = new WeakMap(); // Range -> { text, locate(offset in text) -> [node, offset] }
  let isSkipped = () => false; // element -> inside content the user chose not to hear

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
      case "EXTRACT_SELECTION": {
        const previousRanges = sentenceRanges;
        try {
          const result =
            msg.type === "EXTRACT_SELECTION" ? extractSelection(msg) : extract(msg);
          // The session being read keeps its place, so it needs its ranges back.
          if (!result.ok) sentenceRanges = previousRanges;
          port.postMessage({ type: "EXTRACT_RESULT", ...result });
        } catch (e) {
          sentenceRanges = previousRanges;
          port.postMessage({ type: "EXTRACT_RESULT", ok: false, reason: "empty" });
        }
        break;
      }
      case "HIGHLIGHT":
        highlight(msg.i);
        break;
      case "HIGHLIGHT_WORD":
        highlightWord(msg);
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

  function isDataTable(table) {
    // Same idea as Readability's _markDataTables, but looks only at the table's
    // own parts: a page-layout table must not count as data because a table
    // nested in it has headers. When unsure, answer false so prose stays read.
    const role = table.getAttribute("role");
    if (role === "presentation" || role === "none") return false;
    if (table.getAttribute("datatable") === "0") return false;

    const rows = [...table.rows];
    if (table.getAttribute("summary") || table.caption || table.tHead || table.tFoot) return true;
    if (rows.some(row => [...row.cells].some(cell => cell.tagName === "TH"))) return true;

    if (table.querySelector("table,h1,h2,h3,h4,h5,h6")) return false;
    const columns = Math.max(
      0,
      ...rows.map(row => [...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0))
    );
    if (rows.length <= 1 || columns <= 1) return false;
    return rows.length >= 10 || columns > 4 || rows.length * columns > 10;
  }

  function makeSkipTest({ readCode, readTables }) {
    const verdicts = new Map(); // table -> isDataTable(table)
    return el => {
      if (!readCode && el.closest("pre")) return true;
      if (readTables) return false;
      for (let t = el.closest("table"); t; t = t.parentElement.closest("table")) {
        if (!verdicts.has(t)) verdicts.set(t, isDataTable(t));
        if (verdicts.get(t)) return true;
      }
      return false;
    };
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

    blocks = blocks.filter(el => !el.closest(SKIP));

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
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: n => {
        if (n.nodeType === Node.ELEMENT_NODE)
          return n.tagName === "BR" && n.closest(BLOCKS) === el
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        if (!n.data || n.parentElement.closest("script,style,noscript"))
          return NodeFilter.FILTER_REJECT;
        // Only DIRECT text: text whose nearest block ancestor is el itself.
        // Text inside a nested block is that block's own to read.
        if (n.parentElement.closest(BLOCKS) !== el) return NodeFilter.FILTER_REJECT;
        // <th> and <caption> aren't BLOCKS, so in a table nested in e.g. an <li>
        // their text would otherwise count as the <li>'s own.
        if (isSkipped(n.parentElement)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let n; (n = walker.nextNode()); ) {
      if (n.nodeType === Node.TEXT_NODE) parts.push({ node: n, start: 0, text: n.data });
      else if (parts.length) parts[parts.length - 1].text += BR;
    }
    return sentencesForParts(parts, kind, seg);
  }

  /* parts: consecutive pieces of text nodes forming one paragraph, as
     { node, start, text } where `start` is the offset of `text` in the node. */
  function sentencesForParts(parts, kind, seg) {
    if (parts.length === 0) return [];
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
    const parent = parts[0].node.parentElement;
    // Text without a parent came from a form field or frame: keep its lines.
    const keepLines = !parent || parent.closest("pre");
    // Blank out footnote marks such as "[1]": they aren't read, and the
    // segmenter would break inside them. They follow their word directly, unlike
    // an editor's "we lost [12] aircraft".
    if (!keepLines) text = text.replace(/(?<=[\p{L}\p{N}.,;:!?)\]”’%]["']?)\[(?:\d{1,3}|[a-z]|note \d+|citation needed)\]/gu, m => " ".repeat(m.length));
    if (!norm(text)) return [];

    // Intl.Segmenter ends a sentence at every line break, but in HTML a line
    // break is just a space, unlike a <br>. Swap one-for-one so offsets still
    // match the DOM.
    const flat = keepLines ? text : text.replace(/[^\S\u2029]/g, " ");
    const pieces = kind === "heading" ? [{ index: 0, segment: flat }] : [...seg.segment(flat)];

    // A <br> or a new line of code ends a sentence whatever follows it. Lines of
    // a form field or frame may just be wrapped, so isFalseBreak decides there.
    const hardBreak = parent && keepLines ? /[\n\u2029]/ : /\u2029/;
    const spans = [];
    for (const p of pieces) {
      let s = p.index,
        e = p.index + p.segment.length;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      if (s === e) continue;
      const prev = spans[spans.length - 1];
      const sameLine = prev && !hardBreak.test(flat.slice(prev.e, s));
      if (sameLine && isFalseBreak(flat.slice(prev.s, prev.e), flat.slice(s, e))) prev.e = e;
      else spans.push({ s, e });
    }

    // A lone "* * *" has nothing to say.
    return spans.filter(({ s, e }) => /[\p{L}\p{N}]/u.test(text.slice(s, e))).map(({ s, e }) => {
      const range = new Range();
      const [sn, so] = locate(nodes, starts, offsets, s);
      const [en, eo] = locate(nodes, starts, offsets, e);
      range.setStart(sn, so);
      range.setEnd(en, eo);
      const raw = text.slice(s, e);
      let rawOffsets = null; // offset in the normalized text -> offset in raw
      sentenceTexts.set(range, {
        text: norm(raw),
        locate(offset) {
          rawOffsets ??= [...raw.matchAll(/\s+|\S/g)].flatMap(m => m.index);
          return locate(nodes, starts, offsets, s + rawOffsets[offset]);
        },
      });
      return { text: norm(raw), range };
    });
  }

  // A word list as a pattern that matches text ending in one of them and a ".".
  const endsIn = words => new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${words.trim().replace(/\s+/g, "|")})\\.$`, "u");
  // Abbreviations that are always followed by more of the same sentence.
  const ALWAYS_JOIN = endsIn(`
    Gens? Lts? Cols? Maj Capt Cpt Cmdr Cdr Adm Ens Sgt Cpl Pfc Pvt Spc Brig
    Secs? Sens? Reps? Govs? Pres Supt Insp Det Ofc Ald Atty Asst Hon
    Drs? Mr Mrs Ms Messrs Mme Mlle Profs? Rev Fr Msgr
    Mt Ft Natl Intl vs e\\.g i\\.e approx`);
  // Abbreviations that join only when a number follows ("No. 5", "Dec. 14").
  const JOIN_NUMBER = endsIn(`
    Nos? Figs? Vols? Ch pp? Pp Art Para Pt Eq Ed Op Ver Ref Ext Flt Hwy Rte Apt Est Approx
    Jan Feb Mar Apr Jun Jul Aug Sept? Oct Nov Dec`);
  // Days join a date or time ("Tues. Dec. 3", "Sat. 5 p.m.").
  const DAY = endsIn("Mon Tues? Wed Thurs? Fri Sat Sun");
  const DATE = /^(?:\d|(?:Jan|Feb|Mar|Apr|May|June?|July?|Aug|Sept?|Oct|Nov|Dec)(?:[a-z]*|\.)(?!\p{L}))/u;
  // Abbreviations, initials and names that can also end a sentence ("U.S.", "Inc.", "J.").
  const MAYBE_JOIN = new RegExp(
    endsIn(`
      (?:\\p{L}\\.)*\\p{L} Ph\\.D
      Inc Corp Cos? Ltd Bros Dept Assn Univ Jr Sr St Ave Blvd Rd
      Ala Ariz Ark Calif Colo Conn Del Fla Ga Ill Ind Kan Ky La Md Mass Mich Minn Miss Mo Mont
      Neb Nev Okla Ore Pa Penn Tenn Tex Va Vt Wash Wis Wyo`).source + "|(?:^|\\s)Yahoo!$",
    "u"
  );
  // "6 p.m." ends a sentence unless a day, month or time zone follows.
  const CLOCK = /(?:^|[^\p{L}\p{N}])[ap]\.m\.$/iu;
  const AFTER_CLOCK =
    /^\(?(?:(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day|(?:Jan|Feb|Mar|Apr|May|June?|July?|Aug|Sept?|Oct|Nov|Dec)(?:[a-z]*|\.)|[ECMP][SD]?T|GMT|UTC|BST|CES?T|Eastern|Central|Mountain|Pacific|Zulu|Local)(?![\p{L}\p{N}])/u;
  // Words that normally start a new sentence, so a MAYBE_JOIN break is real.
  const STARTER =
    /^[^\p{L}\p{N}]*(?:The|An?|It|Its|It['’]s|He|She|They|We|I|I['’]m|You|This|That|These|Those|There|Here|In|On|At|As|By|For|From|With|After|Before|During|Since|While|When|Where|Why|What|Who|How|If|Although|Though|But|And|Or|So|Yet|However|Meanwhile|Moreover|Still|Now|Then|Not|No|Yes|Our|My|His|Her|Their|Your|Some|Many|Most|Both|All|Each|Also|Once|Until|To|Of|Is|Are|Was|Were|Do|Does|Did|Can|Could|Would|Should|According)(?![\p{L}\p{N}])/u;

  function isFalseBreak(prev, next) {
    if (!/[\p{L}\p{N}]/u.test(next)) return true; // stray closing quote or bracket
    if (/^[^\p{L}\p{N}]*\p{Ll}/u.test(next)) return true; // starts lowercase
    if (prev.length < 4) return true; // tiny fragment, e.g. "1."
    if (ALWAYS_JOIN.test(prev)) return true;
    if (JOIN_NUMBER.test(prev)) return /^\d/.test(next);
    if (DAY.test(prev)) return DATE.test(next);
    if (/(?:^|\s)Tech\.$/.test(prev)) return next.startsWith("Sgt.");
    if (CLOCK.test(prev)) return AFTER_CLOCK.test(next);
    return MAYBE_JOIN.test(prev) && !STARTER.test(next);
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
        let at = 0;
        splitLong(speak).forEach((part, k) => {
          at = speak.indexOf(part, at);
          chunks.push({ i: si, at, text: part, kind, newBlock: firstInBlock && k === 0 });
          at += part.length;
        });
        si++;
        firstInBlock = false;
      }
    }
    return chunks;
  }

  function extract({ from, readCode, readTables }) {
    if (from && from.inFrame) return { ok: false, reason: "outside-article" };
    const found = findArticleBlocks();
    if (!found.ok) return found;

    isSkipped = makeSkipTest({ readCode, readTables });
    const seg = makeSegmenter();
    const chunks = buildChunks(
      found.blocks
        .filter(el => !isSkipped(el))
        .map(el => {
          const kind = /^H[1-6]$/.test(el.tagName) ? "heading" : "body";
          return { kind, sentences: sentencesForBlock(el, kind, seg) };
        })
    );
    // Reading out just the headings of an all-code page would look like a bug.
    if (
      chunks.every(c => c.kind === "heading") &&
      found.blocks.some(el => isSkipped(el) && norm(el.textContent))
    )
      return { ok: false, reason: "all-skipped" };
    if (chunks.length === 0) return { ok: false, reason: "empty" };

    const { startIndex, caret } = from ? findStart(from.targetElementId) : { startIndex: 0 };
    if (startIndex < 0) return { ok: false, reason: "outside-article" };
    const opening = caret ? openingAt(chunks, startIndex, caret) : null;
    // The colour of a word selected by the right-click would cover the highlight.
    if (from && !getSelection().isCollapsed) getSelection().collapseToStart();
    return { ok: true, title: found.title, sentences: chunks, startIndex, opening };
  }

  /* Reading starts at the clicked word: the rest of the chunk holding it, as
     { pos, chunk }. null when that is the whole sentence. */
  function openingAt(chunks, i, [node, offset]) {
    const range = sentenceRanges[i];
    const { text, locate } = sentenceTexts.get(range);
    const click = new Range();
    click.setStart(node, offset);
    const word = [...text.matchAll(/\S+/g)].find(m => {
      const [n, o] = locate(m.index + m[0].length - 1);
      return click.comparePoint(n, o) >= 0; // its last letter is at or after the click
    });
    if (!word || word.index === 0) return null;
    const pos = chunks.findLastIndex(c => c.i === i && c.at <= word.index);
    const chunk = chunks[pos];
    const rest = chunk.text.slice(word.index - chunk.at);
    return /[\p{L}\p{N}]/u.test(rest) ? { pos, chunk: { ...chunk, at: word.index, text: rest } } : null;
  }

  /* startIndex: the sentence under the right-click, or the next one when the
     click hit something unread inside the article (image, ad, gap between
     paragraphs). -1 when it was outside the article.
     caret: the exact spot as [node, offset], when it is inside that sentence. */
  function findStart(targetElementId) {
    let target = browser.menus.getTargetElement(targetElementId);
    while (target && target.getRootNode() instanceof ShadowRoot) target = target.getRootNode().host;
    if (!target || !target.isConnected) return { startIndex: -1 };

    const whole = new Range();
    whole.setStart(sentenceRanges[0].startContainer, sentenceRanges[0].startOffset);
    const last = sentenceRanges[sentenceRanges.length - 1];
    whole.setEnd(last.endContainer, last.endOffset);
    const article = whole.commonAncestorContainer;
    if (!article.contains(target) && !target.contains(article)) {
      // Readability drops the headline, but it is an obvious place to start.
      return { startIndex: target.closest("h1") ? 0 : -1 };
    }

    // A right-click moves the caret to the clicked text, which is the only
    // trace of the exact position: the menu reports just the element.
    const sel = getSelection();
    if (sel.rangeCount && target.contains(sel.getRangeAt(0).startContainer)) {
      const { startContainer, startOffset } = sel.getRangeAt(0);
      const startIndex = sentenceAt(startContainer, startOffset);
      const inside =
        startIndex >= 0 && sentenceRanges[startIndex].comparePoint(startContainer, startOffset) === 0;
      return { startIndex, caret: inside ? [startContainer, startOffset] : null };
    }

    const visible = sentenceRanges.findIndex(
      r => r.intersectsNode(target) && r.getBoundingClientRect().bottom > 0
    );
    return { startIndex: visible >= 0 ? visible : sentenceAt(target, 0) };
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
        if (n.tagName === "BR" && current) current.parts[current.parts.length - 1].text += BR;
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
    CSS.highlights.delete("tts-word");
    const rect = r.getBoundingClientRect();
    if (rect.top < 80 || rect.bottom > innerHeight - 80) {
      const el =
        r.startContainer.nodeType === Node.TEXT_NODE
          ? r.startContainer.parentElement
          : r.startContainer;
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  /* start, end: offsets of the word in the spoken text of sentence i. */
  function highlightWord({ i, start, end }) {
    const sentence = sentenceTexts.get(sentenceRanges[i]);
    if (!sentence || sentenceRanges[i].collapsed) return;
    const last = Math.min(end, sentence.text.length) - 1; // headings are read with an added "."
    if (last < start) return;
    const word = new Range();
    const [endNode, endOffset] = sentence.locate(last);
    try {
      word.setStart(...sentence.locate(start));
      word.setEnd(endNode, endOffset + 1);
    } catch {
      return; // page mutated under us
    }
    const mark = new Highlight(word);
    mark.priority = 1; // above the sentence
    CSS.highlights.set("tts-word", mark);
  }

  function clearHighlight() {
    try {
      CSS.highlights.delete("tts-word");
      CSS.highlights.delete("tts-current");
    } catch {}
  }
})();
