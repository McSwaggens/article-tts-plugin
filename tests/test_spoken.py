"""Checks how server/src/tts_server/spoken.py rewrites text for the voice.

    uv --directory server run python ../tests/test_spoken.py
"""

import unittest

from tts_server.spoken import Spoken

NAVY = "The Navy fighter jet fired a missile at a drone near the carrier. Pilots used radar."
CHIPS = "TSMC and Intel make semiconductors. The chip uses silicon wafers. Apple ships phones."


class SpokenTest(unittest.TestCase):
    def check(self, cases, context=""):
        for text, expected in cases:
            with self.subTest(text):
                self.assertEqual(Spoken(text, context).text, expected)

    def test_brackets_and_footnotes(self):
        self.check([
            ("Actually, [it was Air Force] Gen. X.", "Actually, it was Air Force General X."),
            ("It opened.[1] Rebuilt.[12]", "It opened. Rebuilt."),
            ('He said "no."[3] Then.', 'He said "no." Then.'),
            ("This is [a] win; we lost [12] jets.", "This is a win; we lost 12 jets."),
        ])

    def test_units(self):
        self.check([
            ("At 50,000ft and 600kts.", "At 50,000 feet and 600 knots."),
            ("A 60-ft wingspan, 1 ft, 100 ft-lb.", "A 60-foot wingspan, 1 foot, 100 ft-lb."),
        ])

    def test_nm_by_nearby_words(self):
        self.check([
            ("A 3nm process.", "A 3 nanometer process."),
            ("A wavelength of 1,064nm.", "A wavelength of 1,064 nanometers."),
            ("A 50nm film.", "A 50 nanometer film."),
            ("Apple ships its first 3nm chip.", "Apple ships its first 3 nanometer chip."),
            ("Its range of 7nm chips.", "Its range of 7 nanometer chips."),
            ("It was 5nm away.", "It was 5 nautical miles away."),
            ("A 350 nm combat radius.", "A 350 nautical mile combat radius."),
            ("A range of 5nm.", "A range of 5 nautical miles."),
        ])

    def test_nm_by_article(self):
        self.check([("The aircraft's laser works at 1,064nm.", "The aircraft's laser works at 1,064 nanometers."),
                    ("It reaches 28nm.", "It reaches 28 nautical miles."),
                    ("A 10nm wide zone.", "A 10 nautical mile wide zone."),
                    ("It flew 150nm in light rain.", "It flew 150 nautical miles in light rain."),
                    ("It is only 5nm thick.", "It is only 5 nanometers thick.")], NAVY)
        self.check([("It flew 12nm off the coast.", "It flew 12 nautical miles off the coast."),
                    ("It reaches 28nm.", "It reaches 28 nanometers.")], CHIPS)

    def test_abbreviations(self):
        self.check([
            ("Tech. Sgt. Diaz met Pfc. Lee.", "Technical Sergeant Diaz met Private First Class Lee."),
            ("Asst. Sec. of State Hale.", "Assistant Secretary of State Hale."),
            ("Sec. Hale cited Sec. 3.", "Secretary Hale cited Section 3."),
            ("See pp. 10 to 12 and p. 14.", "See pages 10 to 12 and page 14."),
            ("From Calif. to Fla.", "From California to Florida."),
            ("The Ill. Senate met.", "The Illinois Senate met."),
            ("They met after Mass.", "They met after Mass."),
            ("He likes art. 5 paintings sold.", "He likes art. 5 paintings sold."),
            ("Big Tech. won.", "Big Tech. won."),
            ("On Elm Rd.", "On Elm Road."),
            ("Del. Smith left Dover, Del., today.", "Del. Smith left Dover, Delaware, today."),
            ("They met in Va. Troops left.", "They met in Virginia. Troops left."),
            ("The Va. Senate met.", "The Virginia Senate met."),
        ])

    def test_word_timings_point_at_the_original(self):
        text = "Pfc. \U0001f600 Lee flew 12nm away."
        spoken = Spoken(text)
        words = []
        pos = 0
        utf16 = lambda s: len(s.encode("utf-16-le")) // 2
        for k, word in enumerate(spoken.text.split(" ")):
            start = spoken.text.index(word, pos)
            pos = start + len(word)
            if any(c.isalnum() for c in word):
                words.append((utf16(spoken.text[:start]), utf16(spoken.text[:pos]), k))
        raw = text.encode("utf-16-le")
        marked = [raw[2 * a : 2 * b].decode("utf-16-le") for a, b, _ in spoken.original(words)]
        self.assertEqual(marked, ["Pfc.", "Lee", "flew", "12", "nm", "away."])


if __name__ == "__main__":
    unittest.main()
