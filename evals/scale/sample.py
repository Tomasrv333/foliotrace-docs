"""Samples CPU and memory of the Compose containers while folio.scale runs (R3).

    python evals/scale/sample.py --out out/scale/stats.jsonl [--every 5] &     # until killed
    python evals/scale/sample.py --summarize out/scale/stats.jsonl --report out/scale/scale.json

Each line: time and, per container, CPU (% of one core) and memory in MiB, from `docker stats`.
`--summarize` groups the samples by service (db, embed, llm, worker, including `compose run`
containers) and by phase window (timings in scale.json), and writes the peak and mean memory and
CPU of each into the report under "resources", plus the peak of their sum.
"""
import argparse
import json
import re
import subprocess
import time
from pathlib import Path

UNITS = {"b": 1 / 2**20, "kib": 1 / 1024, "kb": 1 / 1024, "mib": 1, "mb": 1, "gib": 1024, "gb": 1024}


def mib(text: str) -> float:
    m = re.match(r"([\d.]+)\s*([a-zA-Z]+)", text.strip())
    return float(m.group(1)) * UNITS[m.group(2).lower()] if m else 0.0


def service(name: str) -> str:
    for s in ("worker", "embed", "llm", "db"):
        if re.search(rf"[-_]{s}([-_]|$)", name):
            return s
    return name


def sample(out: Path, every: float):
    with out.open("a") as f:
        while True:
            t = time.time()
            done = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{json .}}"], capture_output=True, text=True)
            rows = {}
            for line in done.stdout.splitlines():
                s = json.loads(line)
                svc = service(s["Name"])
                cur = rows.setdefault(svc, dict(cpu=0.0, mem=0.0))
                cur["cpu"] += float(s["CPUPerc"].rstrip("%") or 0)
                cur["mem"] += mib(s["MemUsage"].split("/")[0])
            f.write(json.dumps(dict(t=t, s=rows)) + "\n")
            f.flush()
            time.sleep(max(0.0, every - (time.time() - t)))


def summarize(stats: Path, report: Path):
    samples = [json.loads(line) for line in stats.read_text().splitlines() if line.strip()]
    data = json.loads(report.read_text())
    out = {}
    for phase, w in data.get("timings", {}).items():
        window = [s for s in samples if w["started"] <= s["t"] <= w.get("ended", 1e12)]
        if not window:
            continue
        per = {}
        for svc in sorted({k for s in window for k in s["s"]}):
            mem = [s["s"][svc]["mem"] for s in window if svc in s["s"]]
            cpu = [s["s"][svc]["cpu"] for s in window if svc in s["s"]]
            per[svc] = dict(mem_mib_peak=round(max(mem)), mem_mib_mean=round(sum(mem) / len(mem)),
                            cpu_pct_mean=round(sum(cpu) / len(cpu)), cpu_pct_peak=round(max(cpu)))
        total = [sum(v["mem"] for v in s["s"].values()) for s in window]
        cpu = [sum(v["cpu"] for v in s["s"].values()) for s in window]
        out[phase] = dict(samples=len(window), services=per, mem_mib_total_peak=round(max(total)),
                          cpu_pct_total_mean=round(sum(cpu) / len(cpu)))
    data["resources"] = out
    report.write_text(json.dumps(data, indent=1))
    print(json.dumps(out, indent=1))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out")
    p.add_argument("--every", type=float, default=5)
    p.add_argument("--summarize")
    p.add_argument("--report")
    a = p.parse_args()
    if a.summarize:
        summarize(Path(a.summarize), Path(a.report))
    else:
        sample(Path(a.out), a.every)


if __name__ == "__main__":
    main()
