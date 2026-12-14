"""R3: monthly cost projection for the D5 options from a folio.scale report.

    python evals/scale/cost.py --report out/scale/scale.json --prices evals/scale/precios.json --out out/scale

Measured inputs (scale.json): fragments and bytes in PostgreSQL and objects, ingestion time,
peak memory per service, evidence and completion tokens per question. Assumed inputs
(precios.json and ASSUMED below): list prices, memory of the services the benchmark does not run
(API, web, operating system), backup policy, and the size of the scenarios. Every number in
cost.md says which of the two it is.

Writes cost.json and cost.md (Spanish, for the Notion page and the ADR).
"""
import argparse
import json
from pathlib import Path

GIB = 1024 ** 3
# Not measured by folio.scale (the API and the web do not run in it): conservative estimates for
# an ASP.NET Core API and a Next.js server, plus the operating system and Docker. Replace them with
# `docker stats` of a real installation when there is one.
ASSUMED = {"api_mib": 350, "web_mib": 250, "os_mib": 700, "images_gb": 4.5, "headroom": 0.85,
           "completion_tokens_default": 150}
SCENARIOS = {"spec": dict(label="Escenario de la spec (500 PDF, 2 000 preguntas/mes)", scale=1, questions=2000),
             "x10": dict(label="Prueba de carga D6 (5 000 PDF, 20 000 preguntas/mes)", scale=10, questions=20000)}


def usd(prices, server) -> float:
    return round(server["usd"] if "usd" in server else server["eur"] * prices["eur_usd"]["value"], 2)


def project(report: dict, prices: dict) -> dict:
    storage, ingest = report["storage"], report["ingest"]
    res = report.get("resources", {})
    peak = lambda phase, svc: res.get(phase, {}).get("services", {}).get(svc, {}).get("mem_mib_peak", 0)  # noqa: E731
    base_mib = max(sum(peak(ph, s) for s in ("db", "embed", "worker")) for ph in ("ingest", "query", "hnsw")) if res else None
    x10_mib = sum(peak("x10", s) for s in ("db", "embed", "worker")) if "x10" in res else base_mib
    llm_mib = peak("generate", "llm") if "generate" in res else 0
    fixed = ASSUMED["api_mib"] + ASSUMED["web_mib"] + ASSUMED["os_mib"]

    gen = report.get("generate")
    prompt = gen["prompt_tokens"]["mean"] if gen else report["evidence_tokens"]["prompt_mean"]
    completion = gen["completion_tokens"]["mean"] if gen else ASSUMED["completion_tokens_default"]
    per_1000 = {k: round(1000 * (prompt * v["in"] + completion * v["out"]) / 1e6, 4) for k, v in prices["generation"].items()}

    # The decision of ADR 010 adds an HNSW index per model: count it in the database.
    hnsw_gb = report.get("hnsw", {}).get("index_bytes", 0) / GIB
    db_gb = storage["database_bytes"] / GIB + hnsw_gb
    obj_gb = storage.get("objects_bytes", 0) / GIB
    x10 = report.get("x10", {})
    db_x10_gb = (x10["storage"]["database_bytes"] + x10.get("hnsw", {}).get("index_bytes", 0)) / GIB if "storage" in x10 else db_gb * 10
    docs = report["corpus"]["docs"]
    out = dict(measured=dict(ram_mib_without_llm=base_mib, ram_mib_x10=x10_mib, ram_mib_llm=llm_mib,
                             db_gb=round(db_gb, 3), db_x10_gb=round(db_x10_gb, 3), hnsw_gb=round(hnsw_gb, 3), objects_gb=round(obj_gb, 3), fragments=storage["fragments"],
                             ingest_hours=round(ingest["wall_s"] / 3600, 2), prompt_tokens=prompt, completion_tokens=completion,
                             generation_source="local llm usage (Qwen3 tokenizer)" if gen else "embedder tokenizer, completion assumed"),
               assumed=ASSUMED, per_1000_questions_usd=per_1000,
               per_100_documents=dict(db_gb=round(db_gb * 100 / docs, 3), objects_gb=round(obj_gb * 100 / docs, 3),
                                      ingest_minutes=round(ingest["wall_s"] / 60 * 100 / docs, 1)),
               scenarios={})
    r2 = prices["object_storage"]
    for key, sc in SCENARIOS.items():
        s = sc["scale"]
        ram = (x10_mib if s > 1 else base_mib) or 0
        need_gb = (ram + fixed) / 1024
        need_llm_gb = (ram + fixed + llm_mib) / 1024
        db = db_x10_gb if s > 1 else db_gb
        disk_gb = db + obj_gb * s + ASSUMED["images_gb"] + 2  # + models and images
        # A dump holds no index: count the table data only (database minus the HNSW index).
        backup_gb = prices["backups"]["daily_copies_kept"] * ((db - hnsw_gb * s) * prices["backups"]["dump_ratio"] + obj_gb * s)
        r2_usd = round(max(0.0, backup_gb - r2["free_gb"]) * r2["usd_gb_month"], 2)
        r2_usd_2027 = round(max(0.0, backup_gb - r2["free_gb"]) * r2["usd_gb_month_from_2027_new_accounts"], 2)
        gen_usd = {k: round(v * sc["questions"] / 1000, 2) for k, v in per_1000.items()}
        options = []
        for sid, srv in prices["servers"].items():
            fits = need_gb <= srv["ram_gb"] * ASSUMED["headroom"] and disk_gb <= srv["disk_gb"] * 0.8
            fits_llm = need_llm_gb <= srv["ram_gb"] * ASSUMED["headroom"] and disk_gb <= srv["disk_gb"] * 0.8
            price = usd(prices, srv)
            options.append(dict(server=sid, label=srv["label"], server_usd=price, available=srv["available"],
                                fits_api_generation=fits, fits_local_generation=fits_llm,
                                provider_backup_usd=round(price * srv["backup_share"], 2),
                                total_api_generation_usd=round(price + r2_usd + gen_usd["gemini-2.5-flash-lite"], 2) if fits else None,
                                total_local_generation_usd=round(price + r2_usd, 2) if fits_llm else None))
        out["scenarios"][key] = dict(label=sc["label"], ram_needed_gb=round(need_gb, 2), ram_needed_with_llm_gb=round(need_llm_gb, 2),
                                     disk_gb=round(disk_gb, 1), backup_gb=round(backup_gb, 1), r2_usd=r2_usd, r2_usd_2027=r2_usd_2027,
                                     generation_usd=gen_usd, options=options)
    return out


def money(v, cop):
    return "—" if v is None else f"USD {v:,.2f} (≈ {round(v * cop, -3):,.0f} COP)".replace(",", " ")


def markdown(c: dict, prices: dict) -> str:
    cop = prices["cop_usd"]["value"]
    m = c["measured"]
    lines = [f"# Proyección de costo (precios del {prices['checked']})", "",
             "Medido: RAM, almacenamiento, tiempos y tokens de `scale.json`. Supuesto: precios de lista "
             f"(`precios.json`), RAM de API + web + sistema ({ASSUMED['api_mib']} + {ASSUMED['web_mib']} + {ASSUMED['os_mib']} MiB), "
             f"margen de RAM del {int(ASSUMED['headroom'] * 100)} % y 14 copias diarias completas en R2.", "",
             "| Medida | Valor |", "| --- | --- |",
             f"| RAM pico de db + embeddings + worker | {m['ram_mib_without_llm']} MiB |",
             f"| RAM pico con 10 veces los fragmentos | {m['ram_mib_x10']} MiB |",
             f"| RAM del generador local (Qwen3 1.7B) | {m['ram_mib_llm']} MiB |",
             f"| Base de datos con HNSW / objetos | {m['db_gb']} GB (HNSW {m['hnsw_gb']} GB) / {m['objects_gb']} GB |",
             f"| Base de datos con 10 veces los fragmentos | {m['db_x10_gb']} GB |",
             f"| Ingesta completa | {m['ingest_hours']} h |",
             f"| Tokens por pregunta (entrada / salida) | {m['prompt_tokens']} / {m['completion_tokens']} ({m['generation_source']}) |", "",
             "## Costo unitario", "",
             f"- Por 100 documentos: {c['per_100_documents']['db_gb']} GB de base, {c['per_100_documents']['objects_gb']} GB de objetos, "
             f"{c['per_100_documents']['ingest_minutes']} min de ingesta.",
             "- Por 1 000 preguntas con generación por API: " +
             ", ".join(f"{k} USD {v}" for k, v in c["per_1000_questions_usd"].items()) + ".", ""]
    for sc in c["scenarios"].values():
        lines += [f"## {sc['label']}", "",
                  f"Necesita {sc['ram_needed_gb']} GB de RAM ({sc['ram_needed_with_llm_gb']} GB con generador local), "
                  f"{sc['disk_gb']} GB de disco y {sc['backup_gb']} GB de copias en R2 ({money(sc['r2_usd'], cop)} al mes; "
                  f"{money(sc['r2_usd_2027'], cop)} con la tarifa 2027 de cuentas nuevas). Generación Flash-Lite: "
                  f"{money(sc['generation_usd']['gemini-2.5-flash-lite'], cop)} al mes.", "",
                  "| Servidor | Precio | Disponible hoy | Total con generación por API | Total con generación local |",
                  "| --- | --- | --- | --- | --- |"]
        for o in sc["options"]:
            lines.append(f"| {o['label']} | {money(o['server_usd'], cop)} | {'sí' if o['available'] else 'no (agotado)'} | "
                         f"{money(o['total_api_generation_usd'], cop) if o['fits_api_generation'] else 'no cabe'} | "
                         f"{money(o['total_local_generation_usd'], cop) if o['fits_local_generation'] else 'no cabe'} |")
        lines.append("")
    lines += ["Opciones no modeladas con estas medidas (estimación de la página de D5): " +
              "; ".join(f"{v['label']}: USD {v['usd_low']} a {v['usd_high']}" for v in prices["unmeasured_options"].values()) + "."]
    return "\n".join(lines) + "\n"


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--report", required=True)
    p.add_argument("--prices", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args()
    report, prices = json.loads(Path(a.report).read_text()), json.loads(Path(a.prices).read_text())
    c = project(report, prices)
    out = Path(a.out)
    (out / "cost.json").write_text(json.dumps(c, indent=1, ensure_ascii=False))
    (out / "cost.md").write_text(markdown(c, prices))
    print(markdown(c, prices))


if __name__ == "__main__":
    main()
