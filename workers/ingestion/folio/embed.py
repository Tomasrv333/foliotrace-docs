"""Embedding port, the deterministic lexical double and the HTTP adapter for real models.

The lexical adapter hashes normalized Spanish tokens into a fixed vector. It is a test double
that keeps the pgvector path real without a model. H3 adds `HttpEmbedder`, which calls an
OpenAI-compatible `/v1/embeddings` endpoint (the llama.cpp server of infra/embed, or a
hosted provider) and applies the query and document prompts that each model expects.
`from_env()` picks the adapter: FOLIO_EMBED_URL and FOLIO_EMBED_MODEL select a real model;
without them the lexical double stays active.
"""
import hashlib
import json
import math
import os
import re
import unicodedata
import urllib.request
from typing import Protocol

STOPWORDS = frozenset(
    "a al como con cual cuales de del desde donde el en es esta este hay la las lo los "
    "me mi para por que quien se su sus tengo un una uno y".split())


class Embedder(Protocol):
    name: str
    dims: int

    def embed(self, text: str) -> list[float]: ...


def embed_many(embedder, texts: list[str]) -> list[list[float]]:
    many = getattr(embedder, "embed_many", None)
    return many(texts) if many else [embedder.embed(t) for t in texts]


def embed_query(embedder, text: str) -> list[float]:
    query = getattr(embedder, "embed_query", None)
    return query(text) if query else embedder.embed(text)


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


# Prompts each model was trained with. Fragments use `document`, questions use `query`.
# The model names are the ones recorded in fragment.model and in every evaluation.
MODELS = {
    "qwen3-embedding-0.6b-f16": dict(
        query="Instruct: Dada una pregunta, recupera el fragmento de documento que la responde\nQuery: ",
        document="", source="ai/qwen3-embedding:0.6B-F16", license="Apache-2.0"),
    "embeddinggemma-300m-q8_0": dict(
        query="task: search result | query: ", document="title: none | text: ",
        source="ai/embeddinggemma:300M-Q8_0", license="Gemma Terms of Use"),
    "granite-embedding-multilingual-278m-f16": dict(
        query="", document="", source="ai/granite-embedding-multilingual:278M-F16", license="Apache-2.0"),
}


class HttpEmbedder:
    """OpenAI-compatible embeddings endpoint. Vectors are L2-normalized here."""

    def __init__(self, url: str, model: str, batch: int = 32, timeout: float = 120):
        if model not in MODELS:
            raise ValueError(f"unknown embedding model {model}; known: {', '.join(MODELS)}")
        self.url, self.name, self.batch, self.timeout = url.rstrip("/"), model, batch, timeout
        self.prompts = MODELS[model]
        self._dims = None

    @property
    def dims(self) -> int:
        # Asked lazily so the worker can start before the embedding service is ready.
        if self._dims is None:
            self._dims = len(self._post(["dimensión"])[0])
        return self._dims

    def _post(self, texts: list[str]) -> list[list[float]]:
        body = json.dumps({"input": texts, "model": self.name}).encode()
        req = urllib.request.Request(self.url + "/v1/embeddings", body, {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            data = sorted(json.load(r)["data"], key=lambda d: d["index"])
        out = []
        for item in data:
            v = item["embedding"]
            norm = math.sqrt(sum(x * x for x in v)) or 1.0
            out.append([x / norm for x in v])
        return out

    def embed_many(self, texts: list[str]) -> list[list[float]]:
        prefix, out = self.prompts["document"], []
        for i in range(0, len(texts), self.batch):
            out += self._post([prefix + t for t in texts[i:i + self.batch]])
        return out

    def embed(self, text: str) -> list[float]:
        return self.embed_many([text])[0]

    def embed_query(self, text: str) -> list[float]:
        return self._post([self.prompts["query"] + text])[0]


def from_env() -> Embedder:
    url, model = os.environ.get("FOLIO_EMBED_URL"), os.environ.get("FOLIO_EMBED_MODEL")
    if url and model:
        return HttpEmbedder(url, model)
    return LexicalHashEmbedder()
