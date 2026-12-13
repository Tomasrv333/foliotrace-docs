"""H3 retrieval: lexical (PostgreSQL full text), exact vector (pgvector) and hybrid (RRF).

Every method searches the active, ready version of each document in one workspace. The
three share the same candidate shape so they can be compared on the same questions:

    {fragment, document, version, page, location, body, similarity, lexical}

`similarity` is the cosine with the question (None for the lexical method when it was not
computed) and `lexical` is the normalized full-text rank, 0 when the fragment had no term in
common. The answer step abstains with thresholds on those two features (see `decide`).
"""
import psycopg

from .embed import Embedder, embed_query, tokens
from .store import vector_literal

PARAMS = {
    "lexical": "to_tsvector('spanish', folio_unaccent(body)) with an OR of the question terms; "
               "ts_rank_cd normalization 32 (rank / (rank + 1))",
    "vector": "pgvector exact cosine (<=>), no index",
    "hybrid": "reciprocal rank fusion of lexical and vector, k = 60, vector weight tuned on ajuste",
    "rrf_k": 60,
    "candidates": 50,
    "per_page": 2,
    "top_k": 5,
}

ACTIVE = ("FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc AND d.active_version=f.version "
          "JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version "
          "WHERE f.space=%(space)s AND v.state='ready' AND f.model=%(model)s AND d.deleted_at IS NULL")
COLUMNS = "f.id, f.doc, f.version, f.page, f.location, f.body"


def tsquery(question: str) -> str | None:
    """OR of the question terms. Terms come from the same tokenizer as the lexical double,
    so only [a-z0-9] reaches to_tsquery and user text cannot inject operators."""
    terms = sorted(set(tokens(question)))
    return " | ".join(terms) if terms else None


def _row(r, similarity=None, lexical=0.0):
    return dict(fragment=str(r[0]), document=str(r[1]), version=str(r[2]), page=r[3], location=r[4],
                body=r[5], similarity=similarity, lexical=lexical)


def lexical(conn: psycopg.Connection, *, space: str, model: str, question: str, limit: int) -> list[dict]:
    q = tsquery(question)
    if q is None:
        return []
    rows = conn.execute(
        f"SELECT {COLUMNS}, ts_rank_cd(f.tsv, query, 32) AS rank "
        f"{ACTIVE} AND f.tsv @@ query ORDER BY rank DESC, f.id LIMIT %(limit)s".replace(
            "FROM fragment f", "FROM to_tsquery('spanish', folio_unaccent(%(q)s)) query, fragment f"),
        dict(space=space, model=model, q=q, limit=limit)).fetchall()
    return [_row(r, lexical=float(r[6])) for r in rows]


def vector(conn: psycopg.Connection, embedder: Embedder, *, space: str, question: str, limit: int,
           query_vector=None) -> list[dict]:
    v = vector_literal(query_vector if query_vector is not None else embed_query(embedder, question))
    rows = conn.execute(
        f"SELECT {COLUMNS}, 1 - (f.embedding <=> %(v)s::vector) {ACTIVE} "
        "ORDER BY f.embedding <=> %(v)s::vector, f.id LIMIT %(limit)s",
        dict(space=space, model=embedder.name, v=v, limit=limit)).fetchall()
    return [_row(r, similarity=float(r[6])) for r in rows]


def fuse(lex: list[dict], vec: list[dict], k: int = PARAMS["rrf_k"], vector_weight: float = 1.0) -> list[dict]:
    """Weighted reciprocal rank fusion. Each fused candidate keeps both features."""
    merged: dict[str, dict] = {}
    for ranking, field, weight in ((lex, "lexical", 1.0), (vec, "similarity", vector_weight)):
        for rank, hit in enumerate(ranking, start=1):
            item = merged.setdefault(hit["fragment"], dict(hit, similarity=None, lexical=0.0, rrf=0.0))
            item[field] = hit[field]
            item["rrf"] += weight / (k + rank)
    return sorted(merged.values(), key=lambda h: (-h["rrf"], h["fragment"]))


def diversify(hits: list[dict], top_k: int, per_page: int = PARAMS["per_page"]) -> list[dict]:
    """Keep at most `per_page` fragments of one page so a repeated page cannot use the budget."""
    out, seen = [], {}
    for hit in hits:
        key = (hit["document"], hit["version"], hit["page"])
        if seen.get(key, 0) >= per_page:
            continue
        seen[key] = seen.get(key, 0) + 1
        out.append(hit)
        if len(out) == top_k:
            break
    return out


def search(conn, embedder: Embedder, method: str, *, space: str, question: str,
           top_k: int = PARAMS["top_k"], query_vector=None, vector_weight: float = 1.0) -> list[dict]:
    n = PARAMS["candidates"]
    if method == "lexical":
        hits = lexical(conn, space=space, model=embedder.name, question=question, limit=n)
    elif method == "vector":
        hits = vector(conn, embedder, space=space, question=question, limit=n, query_vector=query_vector)
    elif method == "hybrid":
        hits = fuse(lexical(conn, space=space, model=embedder.name, question=question, limit=n),
                    vector(conn, embedder, space=space, question=question, limit=n, query_vector=query_vector),
                    vector_weight=vector_weight)
    else:
        raise ValueError(method)
    return diversify(hits, top_k)


def decide(method: str, top: dict | None, thresholds: dict) -> bool:
    """True to answer with `top`, False to abstain.

    lexical: rank >= min_lexical. vector: cosine >= min_similarity. hybrid: the fused first
    candidate is judged by `rule`: "or" (either feature reaches its threshold), "and" (both)
    or "vector" (only the cosine).
    """
    if top is None:
        return False
    sim, lex = top.get("similarity"), top.get("lexical") or 0.0
    if method == "lexical":
        return lex >= thresholds["min_lexical"]
    if method == "vector":
        return sim is not None and sim >= thresholds["min_similarity"]
    near = sim is not None and sim >= thresholds["min_similarity"]
    rule = thresholds.get("rule", "or")
    if rule == "vector":
        return near
    if rule == "and":
        return near and lex >= thresholds["min_lexical"]
    return near or lex >= thresholds["min_lexical"]
