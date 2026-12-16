"""Checks what extension/content/reader.js reads from a page, in headless Firefox.

    uv run --no-project --with selenium python tests/test_extraction.py
"""

import unittest

from firefox import READER, firefox

FILLER = "<p>" + "Filler words, with commas, so that this counts as an article. " * 20 + "</p>"

# Runs an extraction, then plays its sentences to see what gets highlighted.
READ = READER + """
const [request, target, select] = arguments;
const shown = name => [...(CSS.highlights.get(name) || [])].map(r => r.toString()).join("");
if (target) clicked = document.querySelector(target);
if (select) {
  // [selector, offset, selector, offset], counting from the element's first text
  const at = (s, offset) => [document.createTreeWalker(document.querySelector(s), NodeFilter.SHOW_TEXT).nextNode(), offset];
  getSelection().setBaseAndExtent(...at(select[0], select[1]), ...at(select[2], select[3]));
}
const result = send(request);
result.selected = getSelection().toString();
result.stamps = document.querySelectorAll("[data-tts-b]").length;
for (const c of result.sentences || []) {
  send({type: "HIGHLIGHT", i: c.i});
  c.shown = shown("tts-current");
  c.words = [...c.text.matchAll(/\\S+/g)].map(m => {
    send({type: "HIGHLIGHT_WORD", i: c.i, start: c.at + m.index, end: c.at + m.index + m[0].length});
    return shown("tts-word");
  });
}
send({type: "CLEAR_HIGHLIGHT"});
result.left = shown("tts-current") + shown("tts-word");
return result;
"""

CODE = "<p>Before code.</p><pre><code>let a = 1\nlet b = 2</code></pre><p>After code.</p>"
TABLE = (
    "<p>Before table.</p><table><thead><tr><th>Name</th><th>Size</th></tr></thead>"
    "<tbody><tr><td>Mars</td><td>Small</td></tr></tbody></table><p>After table.</p>"
)
STORY = (
    "<h2 id='h'>A heading</h2><p id='a'>First one here. Second <a id='link' href='#'>linked words</a> there.</p>"
    "<div><img id='img' alt='' width='50' height='50'></div><p id='b'>Third one here.</p>"
)


class ExtractionTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.driver = cls.enterClassContext(firefox())

    def page(self, body):
        self.driver.get("data:text/html,<body></body>")
        self.driver.execute_script("document.title = 'Title'; document.body.innerHTML = arguments[0];", body)

    def article(self, html, outside=""):
        self.page(f"{outside}<article>{FILLER}{html}{FILLER}</article>")

    def send(self, request, target=None, select=None):
        return self.driver.execute_script(READ, request, target, select)

    def read(self, html, outside="", **options):
        """The chunks read from an article, without the filler around them."""
        self.article(html, outside)
        result = self.send({"type": "EXTRACT_ARTICLE", **options})
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["stamps"], 0, "marks were left in the page")
        self.assertEqual(result["left"], "", "a highlight was left in the page")
        return [c for c in result["sentences"] if not c["text"].startswith("Filler")]

    def texts(self, html, **options):
        return [c["text"] for c in self.read(html, **options)]

    def start(self, target, caret=None, **frm):
        """Where reading starts after a right-click: (sentence, rest of it if clicked inside)."""
        self.article(STORY, "<h1 id='top'>Headline</h1><footer id='foot'>Footer</footer>")
        select = [target, caret, target, caret] if caret is not None else None
        request = {"type": "EXTRACT_ARTICLE", "from": {"inFrame": False, "targetElementId": 1, **frm}}
        result = self.send(request, target, select)
        if not result["ok"]:
            return result["reason"]
        first = next(c["text"] for c in result["sentences"] if c["i"] == result["startIndex"])
        return first, result["opening"] and result["opening"]["chunk"]["text"]

    def selection(self, body, select=None, **options):
        self.page(body)
        request = {"type": "EXTRACT_SELECTION", "inFrame": False, "fallbackText": "", **options}
        return self.send(request, None, select)

    # What is read

    def test_captions_are_left_out(self):
        html = (
            "<p>Before it.</p><figure><img alt='Alt text'><figcaption>A caption.</figcaption></figure>"
            "<div class='wp-caption'><p class='wp-caption-text'>Old caption.</p></div><p>After it.</p>"
        )
        self.assertEqual(self.texts(html), ["Before it.", "After it."])

    def test_code_is_read_only_when_wanted(self):
        self.assertEqual(self.texts(CODE), ["Before code.", "After code."])
        self.assertEqual(
            self.texts(CODE, readCode=True), ["Before code.", "let a = 1", "let b = 2", "After code."]
        )

    def test_tables_are_read_only_when_wanted(self):
        self.assertEqual(self.texts(TABLE), ["Before table.", "After table."])
        texts = self.texts(TABLE, readTables=True)
        self.assertEqual(texts[0], "Before table.")
        self.assertIn("Mars", texts)

    def test_layout_tables_are_prose(self):
        for table in ("<table role='presentation'><tr><th></th></tr>", "<table>"):
            html = f"{table}<tr><td><p>Laid out in a table.</p></td></tr></table>"
            self.assertEqual(self.texts(html), ["Laid out in a table."])

    def test_a_table_in_a_list_item_is_left_out(self):
        html = f"<ul><li>Item text. {TABLE}</li></ul>"
        self.assertEqual(self.texts(html), ["Item text.", "Before table.", "After table."])

    def test_only_code(self):
        self.page("<article><h2>Listing</h2><pre>" + "let a = 1, b = 2, c = 3;\n" * 60 + "</pre></article>")
        self.assertEqual(self.send({"type": "EXTRACT_ARTICLE"})["reason"], "all-skipped")

    def test_line_breaks(self):
        html = "<p>First line<br>Second line</p><p>One sentence\nover two\n  lines.</p>"
        self.assertEqual(self.texts(html), ["First line", "Second line", "One sentence over two lines."])
        self.assertEqual(self.texts("<p>first line<br>\nsecond line</p>"), ["first line", "second line"])
        self.assertEqual(
            self.texts("<pre>if (a) {\n  go();\n}\nstop();</pre>", readCode=True), ["if (a) {", "go();", "stop();"]
        )

    def test_nested_blocks_are_read_once(self):
        html = "<ul><li>Summary text.<p>Details text.</p></li></ul><blockquote><p>Quoted text.</p></blockquote>"
        self.assertEqual(self.texts(html), ["Summary text.", "Details text.", "Quoted text."])

    def test_text_that_is_not_speech(self):
        html = "<p>* * *</p><p>A fact.<sup>[1]</sup> Another fact.</p><p>Seen.<script>hidden()</script></p>"
        self.assertEqual(self.texts(html), ["A fact.", "Another fact.", "Seen."])

    def test_page_furniture_is_left_out(self):
        texts = self.texts("<p>The story.</p>", outside="<nav><ul><li><a href='#'>Home page</a></li></ul></nav>")
        self.assertEqual(texts, ["The story."])

    def test_headings(self):
        chunks = self.read("<h2>What now</h2><p>One. Two.</p><h3>Really?</h3>")
        self.assertEqual(
            [(c["text"], c["kind"], c["newBlock"]) for c in chunks],
            [
                ("What now.", "heading", True),
                ("One.", "body", True),
                ("Two.", "body", False),
                ("Really?", "heading", True),
            ],
        )

    def test_long_sentences_are_split(self):
        sentence = "It goes on, " * 80 + "and then it ends."
        chunks = self.read(f"<p>{sentence}</p>")
        self.assertGreater(len(chunks), 2)
        self.assertEqual(len({c["i"] for c in chunks}), 1)
        self.assertEqual([c["newBlock"] for c in chunks], [True] + [False] * (len(chunks) - 1))
        self.assertEqual(" ".join(c["text"] for c in chunks), sentence)
        starts = [c["at"] for c in chunks]
        self.assertEqual(starts, sorted(set(starts)))
        for c in chunks:
            self.assertLessEqual(len(c["text"]), 350)
            self.assertEqual(sentence[c["at"] :][: len(c["text"])], c["text"])

    def test_no_article(self):
        self.page("<p>Short.</p>")
        self.assertEqual(self.send({"type": "EXTRACT_ARTICLE"})["reason"], "not-readerable")

    # What is highlighted

    def test_highlights_match_what_is_spoken(self):
        chunks = self.read(
            "<h2>A heading</h2><p>Some <b>bold</b>\n   words, <i>half</i>way \U0001f600 there. The next one.</p>"
        )
        self.assertEqual(len(chunks), 3)
        for c in chunks:
            spoken = c["text"].removesuffix(".").split()
            self.assertEqual(c["shown"].removesuffix(".").split(), spoken)
            self.assertEqual([w.removesuffix(".") for w in c["words"]], spoken)

    # Where reading starts

    def test_start_at_the_clicked_word(self):
        self.assertEqual(self.start("#b", 8), ("Third one here.", "one here."))
        self.assertEqual(self.start("#b", 2), ("Third one here.", None))
        self.assertEqual(self.start("#a", 17), ("Second linked words there.", None))
        self.assertEqual(self.start("#link", 8), ("Second linked words there.", "words there."))

    def test_start_near_the_click(self):
        self.assertEqual(self.start("#img"), ("Third one here.", None))
        self.assertEqual(self.start("#top")[0][:6], "Filler")

    def test_clicks_outside_the_article(self):
        self.assertEqual(self.start("#foot"), "outside-article")
        self.assertEqual(self.start("#b", inFrame=True), "outside-article")

    # Selections

    def test_selection_within_and_across_paragraphs(self):
        body = "<p id='a'>Start of it. More of it.</p><p style='display:none'>Hidden.</p><h2 id='b'>A heading</h2>"
        result = self.selection(body, ["#a", 13, "#a", 20])
        self.assertEqual([c["text"] for c in result["sentences"]], ["More of"])
        self.assertEqual(result["sentences"][0]["shown"], "More of")
        self.assertEqual(result["selected"], "", "the selection would cover the highlight")
        result = self.selection(body, ["#a", 13, "#b", 9])
        self.assertEqual([c["text"] for c in result["sentences"]], ["More of it.", "A heading."])

    def test_selection_out_of_reach(self):
        for options in ({"inFrame": True}, {}):
            result = self.selection("<p>Page.</p>", fallbackText="From a frame. And more.", **options)
            self.assertEqual([c["text"] for c in result["sentences"]], ["From a frame.", "And more."])
            self.assertEqual([c["shown"] for c in result["sentences"]], ["", ""])

    def test_wrapped_lines_in_a_form_field_stay_together(self):
        result = self.selection("<p>Page.</p>", fallbackText="One sentence\nover two lines.")
        self.assertEqual([c["text"] for c in result["sentences"]], ["One sentence over two lines."])

    def test_empty_selection(self):
        self.assertEqual(self.selection("<p>Page.</p>")["reason"], "no-selection")

    def test_a_failed_extraction_keeps_the_old_highlights(self):
        self.article("<p id='a'>The story.</p>")
        shown = self.driver.execute_script(
            READER
            + "const {sentences} = send({type: 'EXTRACT_ARTICLE'});"
            "const {i} = sentences.find(c => c.text === 'The story.');"
            "const {ok} = send({type: 'EXTRACT_SELECTION', inFrame: false, fallbackText: ''});"
            "send({type: 'HIGHLIGHT', i});"
            "return [ok, String([...CSS.highlights.get('tts-current')][0])];"
        )
        self.assertEqual(shown, [False, "The story."])


if __name__ == "__main__":
    unittest.main()
