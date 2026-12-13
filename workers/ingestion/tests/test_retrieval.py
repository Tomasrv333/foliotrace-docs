"""H3 retrieval pieces that do not need the database."""
import unittest

from folio import retrieval
from folio.embed import MODELS, HttpEmbedder


def hit(fragment, page=1, similarity=None, lexical=0.0, doc="d", version="v"):
    return dict(fragment=fragment, document=doc, version=version, page=page, location={}, body="",
                similarity=similarity, lexical=lexical)


class Retrieval(unittest.TestCase):
    def test_tsquery_only_carries_plain_terms(self):
        self.assertEqual(retrieval.tsquery("¿Quién paga el envío? & | ! ':*"), "envio | paga")
        self.assertIsNone(retrieval.tsquery("¿Qué es lo que hay?"))

    def test_rrf_keeps_both_features_and_weights_the_vector_ranking(self):
        lex = [hit("a", lexical=0.5), hit("b", lexical=0.2)]
        vec = [hit("b", similarity=0.9), hit("c", similarity=0.8)]
        fused = retrieval.fuse(lex, vec)
        self.assertEqual([h["fragment"] for h in fused], ["b", "a", "c"])
        self.assertEqual((fused[0]["lexical"], fused[0]["similarity"]), (0.2, 0.9))
        weighted = retrieval.fuse(lex, vec, vector_weight=5)
        self.assertEqual([h["fragment"] for h in weighted][:2], ["b", "c"])

    def test_at_most_two_fragments_per_page(self):
        hits = [hit(str(i), page=1 if i < 4 else 2) for i in range(6)]
        self.assertEqual([h["fragment"] for h in retrieval.diversify(hits, 5)], ["0", "1", "4", "5"])

    def test_decide(self):
        th = {"min_similarity": 0.5, "min_lexical": 0.2}
        self.assertFalse(retrieval.decide("vector", None, th))
        self.assertTrue(retrieval.decide("vector", hit("a", similarity=0.5), th))
        self.assertFalse(retrieval.decide("vector", hit("a", similarity=0.49, lexical=0.9), th))
        self.assertTrue(retrieval.decide("lexical", hit("a", lexical=0.2), th))
        self.assertTrue(retrieval.decide("hybrid", hit("a", similarity=0.1, lexical=0.3), th))
        self.assertFalse(retrieval.decide("hybrid", hit("a", similarity=0.1, lexical=0.3), dict(th, rule="and")))
        self.assertFalse(retrieval.decide("hybrid", hit("a", similarity=0.4, lexical=0.9), dict(th, rule="vector")))

    def test_http_embedder_applies_prompts(self):
        sent = []
        e = HttpEmbedder("http://embed.invalid", "embeddinggemma-300m-q8_0")
        e._post = lambda texts: sent.extend(texts) or [[3.0, 4.0] for _ in texts]
        e.embed_query("¿plazo?")
        e.embed_many(["texto"])
        self.assertEqual(sent, [MODELS[e.name]["query"] + "¿plazo?", MODELS[e.name]["document"] + "texto"])
        with self.assertRaises(ValueError):
            HttpEmbedder("http://embed.invalid", "desconocido")


if __name__ == "__main__":
    unittest.main()
