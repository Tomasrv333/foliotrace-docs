"""Unit checks that run without the database: python -m unittest discover -s tests"""
import json
import math
import unittest
from pathlib import Path

from folio.embed import LexicalHashEmbedder, tokens
from folio.extract import crop_text, extract

import os

EVALS = Path(os.environ.get("FOLIO_EVALS") or Path(__file__).resolve().parent.parent.parent.parent / "evals")


def cosine(a, b):
    return sum(x * y for x, y in zip(a, b))


class Extraction(unittest.TestCase):
    def test_blocks_cover_labelled_regions_including_rotated_page(self):
        for version, split in [("v1", "ajuste"), ("v2", "reserva")]:
            blocks = extract(EVALS / f"{version}.pdf")
            for case in json.loads((EVALS / f"{split}.json").read_text()):
                if not case["citation"]:
                    continue
                cite = case["citation"]
                matches = [b for b in blocks if b.page == cite["page"] and case["answer"] in b.text.replace("\n", " ")]
                self.assertEqual(len(matches), 1, case)
                region = matches[0].region
                want = cite["region"]
                self.assertTrue(region[0] >= want[0] and region[1] >= want[1]
                                and region[2] <= want[2] and region[3] <= want[3], (region, want))
                self.assertIn(case["answer"], crop_text(EVALS / f"{version}.pdf", cite["page"], region))

    def test_multiline_paragraph_is_one_block(self):
        body = [b for b in extract(EVALS / "v1.pdf") if b.page == 1 and "plazo" in b.text]
        self.assertEqual(body[0].text.count("\n"), 1)


class Embedding(unittest.TestCase):
    def test_deterministic_and_normalised(self):
        e = LexicalHashEmbedder()
        a, b = e.embed("Política de gastos"), e.embed("Política de gastos")
        self.assertEqual(a, b)
        self.assertAlmostEqual(math.sqrt(sum(v * v for v in a)), 1.0)

    def test_accents_stopwords_and_plurals(self):
        self.assertEqual(tokens("¿Quién revisa los recibos?"), ["revisa", "recibo"])
        self.assertEqual(tokens("Política"), tokens("politica"))

    def test_unrelated_question_scores_zero(self):
        e = LexicalHashEmbedder()
        self.assertLess(cosine(e.embed("¿Cuál es el importe máximo?"),
                               e.embed("El equipo de Finanzas revisa los recibos.")), 0.35)


if __name__ == "__main__":
    unittest.main()
