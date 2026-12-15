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
  const norm = s => s.replace(/\s+/g, " ").trim();

  let sentenceRanges = []; // sentence index -> live Range
  let isSkipped = () => false; // element -> inside content the user chose not to hear

  const port = browser.runtime.connect({ name: "tts-content" });
  port.onDisconnect.addListener(() => {
    // Background went away (extension reload). Allow a future re-injection.
    window.__ttsInjected = false;
    clearHighlight();
  });

  port.onMessage.addListener(msg => {
    switch (msg.type) {
      case "EXTRACT_ARTICLE":
        try {
          port.postMessage({ type: "EXTRACT_RESULT", ...extract(msg) });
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

  function locate(nodes, starts, pos) {
    // greatest i with starts[i] <= pos
    let lo = 0,
      hi = nodes.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (starts[m] <= pos) lo = m;
      else hi = m - 1;
    }
    return [nodes[lo], Math.min(pos - starts[lo], nodes[lo].data.length)];
  }

  function sentencesForBlock(el, kind, seg) {
    const nodes = [],
      starts = [];
    let text = "";
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: n => {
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
      starts.push(text.length);
      nodes.push(n);
      text += n.data;
    }
    if (!norm(text)) return [];

    // Intl.Segmenter ends a sentence at every line break, but in HTML a line
    // break is just a space. Swap one-for-one so offsets still match the DOM.
    const flat = el.tagName === "PRE" ? text : text.replace(/\s/g, " ");
    const pieces = kind === "heading" ? [{ index: 0, segment: flat }] : [...seg.segment(flat)];

    const spans = [];
    for (const p of pieces) {
      let s = p.index,
        e = p.index + p.segment.length;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      if (s === e) continue;
      const prev = spans[spans.length - 1];
      if (prev && isFalseBreak(flat.slice(prev.s, prev.e), flat.slice(s, e))) prev.e = e;
      else spans.push({ s, e });
    }

    return spans.map(({ s, e }) => {
      const range = new Range();
      const [sn, so] = locate(nodes, starts, s);
      const [en, eo] = locate(nodes, starts, e);
      range.setStart(sn, so);
      range.setEnd(en, eo);
      return { text: norm(text.slice(s, e)), range };
    });
  }

  // Abbreviations that are always followed by more of the same sentence.
  const ALWAYS_JOIN =
    /(?:^|[^\p{L}\p{N}])(?:Gen|Lt|Col|Maj|Capt|Cmdr|Cdr|Adm|Sgt|Cpl|Pvt|Brig|Sec|Sen|Rep|Gov|Pres|Hon|Rev|Dr|Mr|Mrs|Ms|Prof|St|Mt|vs|e\.g|i\.e|approx)\.$/u;
  // Abbreviations that join only when a number follows ("No. 5", "Dec. 14").
  const JOIN_NUMBER =
    /(?:^|[^\p{L}\p{N}])(?:No|Nos|Fig|Figs|Vol|Ch|pp?|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.$/u;
  // Abbreviations and initials that can also end a sentence ("U.S.", "Inc.", "J.").
  const MAYBE_JOIN =
    /(?:^|[^\p{L}\p{N}])(?:(?:\p{L}\.)+|(?:Inc|Corp|Co|Ltd|Jr|Sr|Bros|Dept|Calif|Ariz|Nev|Fla|Va|Md|Tex|Wash|Colo|Conn|Mass)\.)$/u;
  // Words that normally start a new sentence, so a MAYBE_JOIN break is real.
  const STARTER =
    /^[^\p{L}\p{N}]*(?:The|An?|It|Its|It['’]s|He|She|They|We|I|I['’]m|You|This|That|These|Those|There|Here|In|On|At|As|By|For|From|With|After|Before|During|Since|While|When|Where|Why|What|Who|How|If|Although|Though|But|And|Or|So|Yet|However|Meanwhile|Moreover|Still|Now|Then|Not|No|Yes|Our|My|His|Her|Their|Your|Some|Many|Most|Both|All|Each|Also|Once|Until|To|Of|Is|Are|Was|Were|Do|Does|Did|Can|Could|Would|Should|According)(?![\p{L}\p{N}])/u;

  function isFalseBreak(prev, next) {
    if (!/[\p{L}\p{N}]/u.test(next)) return true; // stray closing quote or bracket
    if (/^[^\p{L}\p{N}]*\p{Ll}/u.test(next)) return true; // starts lowercase
    if (prev.length < 4) return true; // tiny fragment, e.g. "1."
    if (ALWAYS_JOIN.test(prev)) return true;
    if (JOIN_NUMBER.test(prev)) return /^\d/.test(next);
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

  function extract(options) {
    const found = findArticleBlocks();
    if (!found.ok) return found;

    isSkipped = makeSkipTest(options);
    const blocks = found.blocks.filter(el => !isSkipped(el));

    const lang = (document.documentElement.lang || "en").split("-")[0] || "en";
    let seg;
    try {
      seg = new Intl.Segmenter(lang, { granularity: "sentence" });
    } catch {
      seg = new Intl.Segmenter("en", { granularity: "sentence" });
    }

    sentenceRanges = [];
    const chunks = [];
    let si = 0;
    for (const el of blocks) {
      const kind = /^H[1-6]$/.test(el.tagName) ? "heading" : "body";
      const sents = sentencesForBlock(el, kind, seg);
      let firstInBlock = true;
      for (const s of sents) {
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
    // Reading out just the headings of an all-code page would look like a bug.
    if (
      chunks.every(c => c.kind === "heading") &&
      found.blocks.some(el => isSkipped(el) && norm(el.textContent))
    )
      return { ok: false, reason: "all-skipped" };
    if (chunks.length === 0) return { ok: false, reason: "empty" };
    return { ok: true, title: found.title, sentences: chunks };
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
