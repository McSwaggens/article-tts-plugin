"""Checks where extension/content/reader.js ends sentences, in headless Firefox.

    uv run --no-project --with selenium python tests/test_sentences.py
"""

import sys
from pathlib import Path

from selenium import webdriver

EXTENSION = Path(__file__).parent.parent / "extension"

# One sentence each.
TOGETHER = """
Then Gen. Wilsbach spoke. / Then Lt. Col. Lee spoke. / Then Maj. Gen. Hill spoke. / Then Vice Adm. Brown left.
Then Cpt. Smith spoke. / Then Cmdr. Lee spoke. / Then Ens. Park saluted. / Then Staff Sgt. Diaz left.
Then Tech. Sgt. Diaz left. / Then Pfc. Miller left. / Then Spc. Adams returned. / Then Gens. Hill and Dale met.
Then Supt. Jones resigned. / Then Insp. Clark called. / Then Det. Harris testified. / Then Ofc. Daniels responded.
Then Ald. Green voted. / Then Atty. Gen. Bonta sued. / Then Asst. Sec. Hale spoke. / Then Sens. Cruz and Warren met.
Then Reps. Khan and Diaz met. / Then Govs. Hill and Dale met. / Then Drs. Smith and Lee met. / Then Messrs. Hall and Oates sang.
Then Profs. Hill and Dale met. / Then Fr. Murphy prayed. / Then Msgr. Riley came. / Then Mme. Curie won. / Then Mlle. Dupont sang.
They left Ft. Bragg today. / They climbed Mt. Everest today. / The Natl. Guard came. / The Intl. Space Station flew.
The Assn. President spoke. / The Univ. Hospital closed. / Near Main St. Bridge traffic stopped. / Near Fifth Ave. Station it rained.
The Sunset Blvd. Theater opened. / The Elm Rd. School closed. / The Penn. Turnpike closed. / The Ill. Senate voted.
The Minn. Vikings won. / The U.S. Navy came. / The N.Y. Times wrote. / The USS John C. Stennis sailed. / The USS John P. Murtha sailed.
Then George H. W. Bush spoke. / Then a Ph.D. Student left. / Then Yahoo! Finance wrote. / It was No. 5 Squadron.
It was Sec. 3 Housing. / It was Art. 5 NATO. / It was Para. 12 Part B. / It was Vol. 2 Issue 4. / It was Eq. 4 Part A.
It was Op. 27 No. 1 Adagio. / It was Pt. 2 Finale. / It was Flt. 93 Memorial. / It was Hwy. 61 Blues. / It was Rte. 66 Diner.
It was Apt. 4 Main. / It was Tues. Dec. 3 Eastern. / It was on Dec. 14. / It ended at 6 p.m. Monday. / It was 9 a.m. EST.
""".replace("\n", " / ")

# Two sentences each, divided by the bar.
APART = """
He lives on Main St. | The shop closed. / He left the U.S. | The plan failed. / She has a Ph.D. | The thesis won.
We met in Dec. | The snow fell. / He said no. | Nobody agreed. / The plan was B. | They left.
He works at Apple Inc. | It grew. / It is in Ill. | The vote passed. / It landed at 6 p.m. | Boeing declined to comment.
He likes art. | Paintings sold well. / She runs the dept. | Budgets fell. / It had sand, sun, etc. | Boats passed.
They hate Big Tech. | Critics agree. / We rested on Sun. | Work resumed. / He read Smith et al. | Nobody else did.
She used Yahoo! | The page loaded.
""".replace("\n", " / ")


def cases(text: str) -> list[list[str]]:
    return [[part.strip() for part in c.split("|")] for c in text.split(" / ") if c.strip()]


def split(paragraphs: list[str]) -> list[list[str]]:
    """The sentences the reader makes of each paragraph."""
    options = webdriver.FirefoxOptions()
    options.add_argument("-headless")
    driver = webdriver.Firefox(options=options)
    try:
        driver.get("data:text/html,<body></body>")
        padding = "Filler words, with commas, so that this counts as an article. " * 20
        driver.execute_script(
            "document.body.innerHTML = '<article></article>';"
            "for (const t of arguments[0]) {"
            "  const p = document.createElement('p'); p.textContent = t; document.body.firstChild.append(p); }",
            [padding, *paragraphs, padding],
        )
        files = ["vendor/Readability-readerable.js", "vendor/Readability.js", "content/reader.js"]
        chunks = driver.execute_script(
            "const module = undefined; let receive, result;"
            "window.__ttsInjected = false;"
            "const browser = {runtime: {connect: () => ({onDisconnect: {addListener() {}},"
            "  onMessage: {addListener(f) { receive = f; }}, postMessage(m) { result = m; }})}};"
            + "\n".join((EXTENSION / f).read_text() for f in files)
            + "\nreceive({type: 'EXTRACT_ARTICLE'}); return result.sentences;"
        )
    finally:
        driver.quit()
    blocks: list[list[str]] = []
    for c in chunks:
        if c["newBlock"]:
            blocks.append([])
        blocks[-1].append(c["text"])
    return [b for b in blocks if not b[0].startswith("Filler")]


def main() -> int:
    expected = cases(TOGETHER) + cases(APART)
    actual = split([" ".join(c) for c in expected])
    assert len(actual) == len(expected), "some paragraphs were not read"
    wrong = [(e, a) for e, a in zip(expected, actual) if e != a]
    for e, a in wrong:
        print("expected", " | ".join(e), "\n     got", " | ".join(a))
    print(f"{len(expected) - len(wrong)} of {len(expected)} correct")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())
