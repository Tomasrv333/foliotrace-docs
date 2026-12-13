"""Download a GGUF embedding model published as an OCI artifact on Docker Hub (ai/*).

huggingface.co is not always reachable; Docker Hub serves the same GGUF files as
model artifacts. The layer digest pins the exact bytes and is verified after download.

    python infra/embed/pull.py                       # selected model of infra/embed/models.json
    python infra/embed/pull.py --model qwen3-embedding-0.6b-f16
    python infra/embed/pull.py --generator               # H4: the chat model (models.json "generator")
    python infra/embed/pull.py ai/other:tag --digest sha256:... --out var/models
"""
import argparse
import hashlib
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REGISTRY = "https://registry-1.docker.io/v2"
ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json", "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json"])
GGUF = ("application/vnd.cncf.model.weight.v1.raw", "application/vnd.docker.ai.gguf.v3")


def token(repo: str) -> str:
    url = f"https://auth.docker.io/token?service=registry.docker.io&scope=repository:{repo}:pull"
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.load(r)["token"]


def get(url: str, tok: str, accept: str | None = None):
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {tok}", **({"Accept": accept} if accept else {})})
    for attempt in range(6):
        try:
            return urllib.request.urlopen(req, timeout=120)
        except urllib.error.HTTPError as e:
            # Anonymous Docker Hub pulls are rate limited; back off and retry.
            if e.code != 429 or attempt == 5:
                raise
            time.sleep(int(e.headers.get("Retry-After") or 0) or 20 * 2 ** attempt)


def gguf_layer(repo: str, tag: str, tok: str) -> dict:
    with get(f"{REGISTRY}/{repo}/manifests/{tag}", tok, ACCEPT) as r:
        manifest = json.load(r)
    if "manifests" in manifest:  # index: take the first entry
        with get(f"{REGISTRY}/{repo}/manifests/{manifest['manifests'][0]['digest']}", tok, ACCEPT) as r:
            manifest = json.load(r)
    return next(layer for layer in manifest["layers"] if layer["mediaType"] in GGUF)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("ref", nargs="?", help="repo:tag, e.g. ai/qwen3-embedding:0.6B-F16")
    ap.add_argument("--model", help="name in infra/embed/models.json (default: the selected one)")
    ap.add_argument("--generator", action="store_true", help="the generation model of models.json (H4)")
    ap.add_argument("--digest", help="expected layer digest; required to pin the bytes")
    ap.add_argument("--name", help="file name in --out (default: from the ref)")
    ap.add_argument("--out", default="var/models")
    args = ap.parse_args()
    if not args.ref:
        pinned = json.loads((Path(__file__).parent / "models.json").read_text())
        entry = pinned["models"][args.model or pinned["generator" if args.generator else "selected"]]
        args.ref, args.digest, args.name = entry["ref"], entry["digest"], entry["file"]
    repo, tag = args.ref.split(":")
    out = Path(args.out) / (args.name or f"{repo.split('/')[-1]}-{tag}.gguf")
    tok = token(repo)
    layer = gguf_layer(repo, tag, tok)
    if args.digest and layer["digest"] != args.digest:
        print(f"{args.ref}: published layer {layer['digest']} differs from pinned {args.digest}", file=sys.stderr)
        return 1
    digest = args.digest or layer["digest"]
    if out.exists() and "sha256:" + hashlib.sha256(out.read_bytes()).hexdigest() == digest:
        print(f"{out} ok"); return 0
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp, sha = out.with_suffix(".part"), hashlib.sha256()
    with get(f"{REGISTRY}/{repo}/blobs/{digest}", tok) as r, tmp.open("wb") as f:
        while chunk := r.read(1 << 20):
            sha.update(chunk); f.write(chunk)
    if "sha256:" + sha.hexdigest() != digest:
        tmp.unlink(); print(f"{args.ref}: digest mismatch", file=sys.stderr); return 1
    tmp.rename(out)
    print(f"{out} {digest} {layer['size']} bytes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
