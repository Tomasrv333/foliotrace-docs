"""Exact vector retrieval, extractive answer and citation resolution for H0.1.

There is no generative model yet: the answer is the cited block itself. When
no block reaches the threshold the response states that evidence is missing
and carries no citation.
"""
import psycopg

from .embed import Embedder, tokens
from .extract import crop_text
from .store import Objects, vector_literal

PARAMS = {
    "search": "pgvector exact cosine (<=>), no index",
    "top_k": 3,
    # Fixed on evals/ajuste.json before running evals/reserva.json.
    "min_similarity": 0.35,
    "scope": "active version of one document in one workspace",
}

INSUFFICIENT = "No encontré evidencia suficiente en el documento para responder."


def retrieve(conn: psycopg.Connection, embedder: Embedder, *, space: str, doc: str, question: str):
    if not tokens(question):
        return []
    rows = conn.execute(
        "SELECT f.id, f.version, f.body, f.location, 1 - (f.embedding <=> %s::vector) AS similarity "
        "FROM fragment f JOIN document d ON d.space=f.space AND d.id=f.doc AND d.active_version=f.version "
        "WHERE f.space=%s AND f.doc=%s AND d.deleted_at IS NULL ORDER BY f.embedding <=> %s::vector, f.id LIMIT %s",
        (vector_literal(embedder.embed(question)), space, doc,
         vector_literal(embedder.embed(question)), PARAMS["top_k"])).fetchall()
    return [dict(fragment=str(r[0]), version=str(r[1]), body=r[2], location=r[3], similarity=float(r[4]))
            for r in rows]


def answer(conn, embedder, *, space: str, doc: str, question: str) -> dict:
    hits = retrieve(conn, embedder, space=space, doc=doc, question=question)
    best = hits[0] if hits and hits[0]["similarity"] >= PARAMS["min_similarity"] else None
    if best is None:
        return {"question": question, "answer": INSUFFICIENT, "citation": None,
                "similarity": hits[0]["similarity"] if hits else None}
    citation = {"workspace": space, "document": doc, "version": best["version"],
                "fragment": best["fragment"], "page": best["location"]["page"],
                "region": best["location"]["region"]}
    return {"question": question, "answer": best["body"].replace("\n", " "), "citation": citation,
            "similarity": round(best["similarity"], 4)}


def resolve(conn, objects: Objects, citation: dict) -> dict | None:
    """Resolve a citation against stored evidence, independent of the active version.

    Returns None when the fragment does not belong to that workspace, document
    and version, or when the region differs from the stored one.
    """
    row = conn.execute(
        "SELECT f.body, f.location, v.object_key, v.label FROM fragment f "
        "JOIN document_version v ON v.space=f.space AND v.doc=f.doc AND v.id=f.version "
        "WHERE f.space=%s AND f.doc=%s AND f.version=%s AND f.id=%s",
        (citation["workspace"], citation["document"], citation["version"], citation["fragment"])).fetchone()
    if row is None:
        return None
    body, location, key, label = row
    if location["page"] != citation["page"] or location["region"] != list(citation["region"]):
        return None
    text = crop_text(objects.path(key), citation["page"], citation["region"])
    return {"label": label, "object_key": key, "page_size": location["pageSize"], "text": text, "body": body}
