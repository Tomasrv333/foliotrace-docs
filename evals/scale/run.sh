#!/usr/bin/env bash
# R3: scale and cost benchmark of the spec scenario, end to end in the development Compose.
#
#   evals/scale/run.sh                       # 500 PDF x 20 pages, 20 % scanned, 2,000 questions
#   DOCS=8 PAGES=4 QUERIES=60 GENERATE=0 X10=0 evals/scale/run.sh     # quick check
#
# Needs: Compose up with --profile embed (and the llm profile when GENERATE > 0), migrations
# applied, the models downloaded (infra/embed/pull.py), POSTGRES_PASSWORD and FOLIO_OBJECTS_DIR as
# in the README, and reportlab/Pillow on the host (evals/requirements.txt). Results go to
# out/scale/: scale.json (numbers), scale-ingest.jsonl (per document), stats.jsonl (docker stats)
# and cost.md / cost.json (evals/scale/cost.py with evals/scale/precios.json).
set -euo pipefail
cd "$(dirname "$0")/../.."
DOCS=${DOCS:-500} PAGES=${PAGES:-20} SCANNED=${SCANNED:-0.2} QUERIES=${QUERIES:-2000}
WORKERS=${WORKERS:-2} GENERATE=${GENERATE:-30} X10=${X10:-1} MODEL=${MODEL:-embeddinggemma-300m-q8_0}
OUT=${OUT:-out/scale} CORPUS=${CORPUS:-var/scale/corpus-$DOCS-$PAGES}
ADMIN_DSN=${ADMIN_DSN:-postgresql://postgres:${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD}@db/folio}
mkdir -p "$OUT"
[ -f "$CORPUS/manifest.json" ] || python evals/scale/corpus.py --out "$CORPUS" --docs "$DOCS" --pages "$PAGES" \
  --scanned "$SCANNED" --queries "$QUERIES"
rm -f "$OUT/stats.jsonl"
python evals/scale/sample.py --out "$OUT/stats.jsonl" &
SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT
run() {
  docker compose run --rm --no-deps -e DATABASE_URL="$ADMIN_DSN" -v "./$CORPUS:/corpus:ro" -v "./$OUT:/out" \
    worker python -m folio.scale --corpus /corpus --out /out --embedder "$MODEL=http://embed:8080" "$@"
}
extra=(--hnsw)
[ "$X10" = 1 ] && extra+=(--x10)
run --workers "$WORKERS" --concurrency 1,4 "${extra[@]}"
if [ "$GENERATE" -gt 0 ]; then
  docker compose --profile embed --profile llm up -d --wait --no-build llm
  run --phases generate --generate "$GENERATE" --concurrency 1
fi
kill $SAMPLER 2>/dev/null || true
python evals/scale/sample.py --summarize "$OUT/stats.jsonl" --report "$OUT/scale.json" >/dev/null
python evals/scale/cost.py --report "$OUT/scale.json" --prices evals/scale/precios.json --out "$OUT"
