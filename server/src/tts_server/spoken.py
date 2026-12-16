"""Rewrites text so that Drama 3 reads it properly.

Only what it was heard to get wrong: it takes [bracketed text] for a delivery
cue and leaves it out, and it misreads some units, names and abbreviations.
"""

import re

# Names it reads differently from one time to the next.
NAMES = {"NGAD": "en-gad"}


def _table(text: str) -> dict[str, str]:
    """"Gen General, Lt Lieutenant" as a dict."""
    return dict(entry.split(maxsplit=1) for entry in text.replace("\n", " ").split(","))


# Abbreviations, written here without their ".". In front of a name:
_TITLES = _table("""
    Gen General, Gens Generals, Lt Lieutenant, Lts Lieutenants, Col Colonel, Cols Colonels,
    Maj Major, Capt Captain, Cpt Captain, Cmdr Commander, Cdr Commander, Adm Admiral,
    Ens Ensign, Sgt Sergeant, Cpl Corporal, Pfc Private First Class, Pvt Private,
    Spc Specialist, Brig Brigadier, Tech Technical, Supt Superintendent, Insp Inspector,
    Det Detective, Ofc Officer, Ald Alderperson, Atty Attorney, Asst Assistant,
    Sec Secretary, Secs Secretaries, Sen Senator, Sens Senators, Rep Representative,
    Reps Representatives, Gov Governor, Govs Governors, Drs Doctors, Prof Professor,
    Profs Professors, Msgr Monsignor""")
# In front of a number:
_NUMBERED = _table("""
    Sec Section, Secs Sections, Art Article, Para Paragraph, Ch Chapter, Eq Equation, Ed Edition,
    Op Opus, Pt Part, Ver Version, Ref Reference, Flt Flight, Apt Apartment, Ext Extension,
    Est established, est established, Approx Approximately, approx approximately,
    Pp Pages, pp pages, p page""")
# Anywhere:
_ANYWHERE = _table("""
    Rd Road, Ave Avenue, Blvd Boulevard, Assn Association, Univ University, Bros Brothers,
    Ala Alabama, Ariz Arizona, Calif California, Colo Colorado, Fla Florida, Ga Georgia,
    Kan Kansas, Ky Kentucky, Md Maryland, Mich Michigan, Minn Minnesota, Neb Nebraska,
    Nev Nevada, Okla Oklahoma, Tenn Tennessee, Tex Texas, Va Virginia, Vt Vermont,
    Wis Wisconsin, Wyo Wyoming""")
# Only before the end of the sentence, where it could also be a word ("after Mass."):
_NOT_LAST = _table("""
    Ark Arkansas, Conn Connecticut, Ill Illinois, Ind Indiana, La Louisiana,
    Mass Massachusetts, Miss Mississippi, Mo Missouri, Mont Montana, Ore Oregon,
    Pa Pennsylvania, Penn Pennsylvania, Wash Washington""")

# A footnote mark follows its word directly; "we lost [12] aircraft" is an edit.
_AFTER_WORD = r"(?:(?<=[\w.,;:!?)\]”’%])|(?<=[\w.,;:!?)\]”’%][\"']))"

_RULES = re.compile(
    r"(?P<ref>" + _AFTER_WORD + r"\[(?:\d{1,3}|[a-z]|note \d+|citation needed)\])"  # footnote marks
    r"|(?P<mark>[\[\]]|<\||\|>)"  # what would start or end a cue
    r"|(?<=\d)(?P<sep>[\s-]?)(?P<unit>nm|NM|ft|kts)(?![\w/]|-lb)"
    r"|\b(?P<name>" + "|".join(NAMES) + r")\b"
    r"|\b(?P<numbered>" + "|".join(_NUMBERED) + r")\.(?=\s?\d)"
    r"|\bTech\.(?=\s+Sgt\.)"
    r"|(?<=[a-z],\s)Del\.(?=,)"  # "Dover, Del.," but not "Del. Smith", a delegate
    r"|\b(?P<title>" + "|".join(t for t in _TITLES if t != "Tech") + r")\.(?=\s+(?:of\b|[^\w\s]?[A-Z]))"
    r"|\b(?P<anywhere>" + "|".join(_ANYWHERE) + r")\."
    r"|\b(?P<not_last>" + "|".join(_NOT_LAST) + r")\.(?=,|\s+\w)"
)
_NANO_THING = (
    r"(?:chips?|process(?:es|ors?)?|nodes?|technology|transistors?|gates?|wafers?|films?|layers?"
    r"|coatings?|(?:nano)?particles?|lasers?|light|wavelengths?)"
)
# One more word may stand before the thing: "a 5nm stealth coating", not "in light rain".
_MIDDLE = r"(?:(?!(?:in|with|at|on|of|by|to|from|for|through|under|using|and|or)\b)[\w-]+ )?"
# A measurement in front of one of these is an adjective: "a 350 nautical mile radius".
_ADJECTIVE = re.compile(
    r"\s+(?:combat|strike|radius|range|wingspan|runway|wide (?!and\b|at\b)\w+|" + _MIDDLE + _NANO_THING + r")\b|-\w", re.I
)

# "nm" is nautical miles or nanometers. First the words around the number:
_NANO_AFTER = re.compile(r"[\s-]+(?:" + _MIDDLE + _NANO_THING + r"|thick|thin)\b", re.I)
_SIZE_AFTER = re.compile(r"[\s-]+(?:wide|in diameter)\b", re.I)  # either, so the topic goes first
_NAUTICAL_AFTER = re.compile(
    r"[\s-]+(?:(?:combat |strike )?(?:radius|range)|away|off(?:shore)?|downrange|out to sea"
    r"|(?:to the )?(?:north|south|east|west)\w*)\b",
    re.I,
)
_NAUTICAL_BEFORE = re.compile(r"\b(?:range|radius|distance)\s(?:[\w-]+\s){0,5}$", re.I)
_NANO_BEFORE = re.compile(r"\b(?:wavelengths?|lasers?|light|infrared|ultraviolet)\b[^.;]{0,40}$", re.I)
# Then what the article is about:
_NAUTICAL_TOPIC = re.compile(
    r"\b(?:aircraft|airspace|missiles?|fighters?|bombers?|helicopters?|drones?|radars?|pilots?|jets?"
    r"|nav(?:y|al)|warships?|ships?|vessels?|carriers?|submarines?|destroyers?|coast|maritime|sail\w*)\b",
    re.I,
)
_NANO_TOPIC = re.compile(
    r"\b(?:chip(?:s|makers?)?|semiconductors?|transistors?|wafers?|lithograph\w*|foundr(?:y|ies)"
    r"|silicon|processors?|[CG]PUs?|TSMC|wavelengths?|photon\w*|nano\w+|microscop\w+|molecul\w+)\b",
    re.I,
)


class Spoken:
    """`text` is what to say; `context` is more of the article, which helps to
    tell what an ambiguous unit means. original() turns word timings for it into timings
    for the text it was made from."""

    def __init__(self, original: str, context: str = ""):
        self._original = original
        self._origin: list[tuple[int, int]] = []  # per character of text: span in original
        pieces = []
        pos = 0
        for m in _RULES.finditer(original):
            pieces.append(original[pos : m.start()])
            self._origin += [(i, i + 1) for i in range(pos, m.start())]
            new = _replacement(m, context)
            pieces.append(new)
            # The separator is replaced too, but shouldn't be highlighted.
            start = m.start("unit") if m["unit"] else m.start()
            self._origin += [(start, m.end())] * len(new)
            pos = m.end()
        pieces.append(original[pos:])
        self._origin += [(i, i + 1) for i in range(pos, len(original))]
        self.text = "".join(pieces)

    def original(self, words: list[tuple[int, int, int]]) -> list[tuple[int, int, int]]:
        """words: (start, end, ms), with offsets in UTF-16 units as in alignment.py."""
        from_utf16 = _utf16_index(self.text)
        to_utf16 = [0]
        for c in self._original:
            to_utf16.append(to_utf16[-1] + (2 if ord(c) > 0xFFFF else 1))
        result = []
        for start, end, ms in words:
            a = self._origin[from_utf16[start]][0]
            b = self._origin[from_utf16[end - 1]][1]
            if result and result[-1][0] == to_utf16[a]:
                continue  # "nautical miles" is one word in the original
            result.append((to_utf16[a], to_utf16[b], ms))
        return result


def _utf16_index(s: str) -> list[int]:
    return [i for i, c in enumerate(s) for _ in range(2 if ord(c) > 0xFFFF else 1)]


def _replacement(m: re.Match, context: str) -> str:
    if m["name"]:
        return NAMES[m["name"]]
    if m["numbered"]:
        return _NUMBERED[m["numbered"]]
    if m["title"]:
        return _TITLES[m["title"]]
    if m["anywhere"]:
        return _ANYWHERE[m["anywhere"]] + ("." if _ends_sentence(m) else "")
    if m["not_last"]:
        return _NOT_LAST[m["not_last"]] + ("." if _ends_sentence(m) else "")
    if m.group().startswith("Tech"):
        return _TITLES["Tech"]
    if m.group() == "Del.":
        return "Delaware"
    if not m["unit"]:
        return ""
    number = re.search(r"[\d,.]*$", m.string[: m.start()]).group().strip(",.").replace(",", "")
    one = number == "1" or m["sep"] == "-" or _ADJECTIVE.match(m.string, m.end())
    unit = m["unit"].lower()
    if unit == "ft":
        name = "foot" if one else "feet"
    elif unit == "kts":
        name = "knot" if one else "knots"
    elif _is_nautical(m, number, context):
        name = "nautical mile" if one else "nautical miles"
    else:
        name = "nanometer" if one else "nanometers"
    if m["sep"] == "-":
        return "-" + name.replace(" ", "-")
    return " " + name


def _ends_sentence(m: re.Match) -> bool:
    """Whether the "." of an abbreviation also ends a sentence."""
    before, after = m.string[: m.start()], m.string[m.end() :]
    if not re.search(r"\w", after):
        return True
    # "They met in Va. Troops left." but not "the Va. Senate" or "from Fla. Gov. Hill"
    return bool(re.search(r"(?:\b(?:in|to|from|near)|,)\s$", before) and re.match(r"\s+[A-Z]\w*(?![\w.])", after))


def _is_nautical(m: re.Match, number: str, context: str) -> bool:
    after = m.string[m.end() :]
    before = re.sub(r"[\d,.]*$", "", m.string[: m.start()])
    if _NANO_AFTER.match(after):
        return False
    if _NAUTICAL_AFTER.match(after) or _NAUTICAL_BEFORE.search(before):
        return True
    if _NANO_BEFORE.search(before):
        return False
    for text in (context, m.string):
        lean = len(_NAUTICAL_TOPIC.findall(text)) - len(_NANO_TOPIC.findall(text))
        if lean:
            return lean > 0
    if _SIZE_AFTER.match(after):
        return False
    try:
        return float(number) >= 20  # a small number on its own is more likely a chip
    except ValueError:
        return True
