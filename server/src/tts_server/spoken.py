"""Rewrites text so that Drama 3 reads it properly.

Only what it was heard to get wrong: it takes [bracketed text] for a delivery
cue and leaves it out, and it misreads a few units and names.
"""

import re

# Names it reads differently from one time to the next.
NAMES = {"NGAD": "en-gad"}

_RULES = re.compile(
    r"(?P<ref>\[(?:\d{1,3}|[a-z]|note \d+|citation needed)\])"  # footnote marks
    r"|(?P<mark>[\[\]]|<\||\|>)"  # what would start or end a cue
    r"|(?<=\d)(?P<sep>[\s-]?)(?P<unit>nm|NM|ft|kts)(?![\w/]|-lb)"
    r"|\b(?P<name>" + "|".join(NAMES) + r")\b"
)
# A measurement in front of one of these is an adjective: "a 350 nautical mile radius".
_ADJECTIVE = re.compile(r"\s+(?:combat|radius|range|process|nodes?|chips?|laser|light|wingspan|runway)\b")
_NAUTICAL = re.compile(r"\b(?:range|radius|miles?|coast|offshore|ships?|aircraft|fl(?:y|ies|ew)|sail)", re.I)
_NANO = re.compile(
    r"\b(?:chips?|process|nodes?|transistor|semiconductor|silicon|lithograph|wavelength|laser|light"
    r"|infrared|ultraviolet|optical)",
    re.I,
)


class Spoken:
    """`text` is what to say. original() turns word timings for it into timings
    for the text it was made from."""

    def __init__(self, original: str):
        self._original = original
        self._origin: list[tuple[int, int]] = []  # per character of text: span in original
        pieces = []
        pos = 0
        for m in _RULES.finditer(original):
            pieces.append(original[pos : m.start()])
            self._origin += [(i, i + 1) for i in range(pos, m.start())]
            new = _replacement(m)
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


def _replacement(m: re.Match) -> str:
    if m["name"]:
        return NAMES[m["name"]]
    if not m["unit"]:
        return ""
    number = re.search(r"[\d,.]*$", m.string[: m.start()]).group().strip(",.").replace(",", "")
    one = number == "1" or m["sep"] == "-" or _ADJECTIVE.match(m.string, m.end())
    unit = m["unit"].lower()
    if unit == "ft":
        name = "foot" if one else "feet"
    elif unit == "kts":
        name = "knot" if one else "knots"
    elif _is_nautical(m.string, number):
        name = "nautical mile" if one else "nautical miles"
    else:
        name = "nanometer" if one else "nanometers"
    if m["sep"] == "-":
        return "-" + name.replace(" ", "-")
    return " " + name


def _is_nautical(text: str, number: str) -> bool:
    if _NAUTICAL.search(text):
        return True
    if _NANO.search(text):
        return False
    try:
        return float(number) >= 20  # "3nm" on its own is more likely a chip
    except ValueError:
        return True
