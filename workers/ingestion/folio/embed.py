"""Embedding port and the deterministic lexical adapter used in H0.1 and CI.

The lexical adapter hashes normalized Spanish tokens into a fixed vector. It
is a test double that keeps the pgvector path real without downloading a
model. A semantic model (BGE-M3 is the spec's candidate) plugs in behind the
same `Embedder` shape once its provider and data handling are approved.
"""
import hashlib
import math
import re
import unicodedata
from typing import Protocol

STOPWORDS = frozenset(
    "a al como con cual cuales de del desde donde el en es esta este hay la las lo los "
    "me mi para por que quien se su sus tengo un una uno y".split())


class Embedder(Protocol):
    name: str
    dims: int

    def embed(self, text: str) -> list[float]: ...


def tokens(text: str) -> list[str]:
    plain = unicodedata.normalize("NFKD", text.lower())
    plain = "".join(c for c in plain if not unicodedata.combining(c))
    words = re.findall(r"[a-z0-9]+", plain)
    out = []
    for word in words:
        if word in STOPWORDS:
            continue
        # Minimal plural folding: "gastos" and "gasto" share a feature.
        if len(word) > 4 and word.endswith("s"):
            word = word[:-1]
        out.append(word)
    return out


class LexicalHashEmbedder:
    name = "folio-lexical-hash-v1"

    def __init__(self, dims: int = 256):
        self.dims = dims

    def embed(self, text: str) -> list[float]:
        vector = [0.0] * self.dims
        for token in tokens(text):
            digest = hashlib.sha256(token.encode()).digest()
            slot = int.from_bytes(digest[:4], "big") % self.dims
            vector[slot] += 1.0 if digest[4] % 2 else -1.0
        norm = math.sqrt(sum(v * v for v in vector))
        return [v / norm for v in vector] if norm else vector
