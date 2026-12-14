"use client";
import { ArrowUpRight } from "lucide-react";
import type { Origin, Provenance } from "./sources";

export type Format = "pdf" | "docx" | "xlsx" | "image";
export type Formula = { formula: string; cached: boolean; computed?: number; mismatch?: boolean };
export type Citation = {
  workspace: string;
  document: string;
  version: string;
  fragment: string;
  page: number;
  region: number[];
  unit?: "pt" | "px" | "cell";
  source?: string;
  kind?: string;
  repeats?: { page: number; region: number[] }[];
  sheet?: string;
  range?: string;
  cells?: string[][];
  formulas?: Record<string, Formula>;
  ocr?: boolean;
  confidence?: number;
};
export type Resolved = {
  citation: Citation;
  text: string;
  title: string;
  label: string;
  file: string;
  format: Format;
  view: string | null;
  pageSize: number[];
  origin: Origin;
  provenance: Provenance | null;
};
/** Where the evidence is: a page, or a sheet and range. */
export const place = (c: Citation) => (c.unit === "cell" && c.range ? c.range : `p. ${c.page}`);

/** The cited evidence in the view of its format, with the region marked. */
export default function Evidence({ resolved, index }: { resolved: Resolved; index: number }) {
  const c = resolved.citation;
  const ocr = c.ocr ? (
    <p className="note">
      Texto reconocido por OCR{c.confidence !== undefined ? ` · confianza ${Math.round(c.confidence)} %` : ""}
    </p>
  ) : null;
  if (resolved.format === "xlsx" && c.cells) {
    const [head, ...rows] = c.cells;
    return (
      <>
        <p className="accent">
          [{index}] {c.range}
        </p>
        <div className="cells">
          <table aria-label={`Celdas citadas ${c.range}`}>
            <thead>
              <tr>
                {head.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {row.map((v, i) => (
                    <td key={i}>
                      <mark>{v}</mark>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {c.formulas && (
          <ul className="formulas">
            {Object.entries(c.formulas).map(([cell, f]) => (
              <li key={cell}>
                <b>{cell}</b> <code>{f.formula}</code> ·{" "}
                {f.cached
                  ? f.mismatch
                    ? `el valor guardado no coincide con el cálculo (${f.computed})`
                    : "valor guardado por Excel"
                  : f.computed !== undefined
                    ? `sin valor guardado; cálculo determinista: ${f.computed}`
                    : "sin valor guardado"}
              </li>
            ))}
          </ul>
        )}
        <a className="open-file" href={resolved.file}>
          Descargar el libro original <ArrowUpRight />
        </a>
      </>
    );
  }
  if (resolved.format === "image" && resolved.view) {
    const [w, h] = resolved.pageSize;
    const [x0, y0, x1, y1] = c.region;
    return (
      <>
        <figure className="shot">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={resolved.view} alt={`Página ${c.page} de ${resolved.title}`} />
          <span
            className="region"
            role="img"
            aria-label={`Región citada [${index}]`}
            style={{
              left: `${(x0 / w) * 100}%`,
              top: `${(y0 / h) * 100}%`,
              width: `${((x1 - x0) / w) * 100}%`,
              height: `${((y1 - y0) / h) * 100}%`,
            }}
          />
        </figure>
        <mark>{resolved.text}</mark>
        <p className="accent">
          [{index}] Página {c.page}
        </p>
        {ocr}
      </>
    );
  }
  const docx = resolved.format === "docx";
  return (
    <>
      <mark>{resolved.text}</mark>
      <p className="accent">
        [{index}] Página {c.page}
        {docx ? " de la vista fija" : ""}
      </p>
      {docx && c.source && <p className="note">Bloque de origen en el DOCX: {c.source}</p>}
      {docx && (c.kind === "header" || c.kind === "footer") && (
        <p className="note">
          {c.kind === "header" ? "Encabezado" : "Pie de página"} del documento
          {c.repeats?.length ? `; se repite en ${c.repeats.length + 1} páginas` : ""}
        </p>
      )}
      {docx && c.kind === "textbox" && <p className="note">Cuadro de texto</p>}
      {ocr}
      <a
        className="open-file"
        href={`${docx && resolved.view ? resolved.view.replace(/\?.*$/, "") : resolved.file}#page=${c.page}`}
        target="_blank"
        rel="noopener"
      >
        {docx ? `Abrir la vista fija en la página ${c.page}` : `Abrir el PDF en la página ${c.page}`} <ArrowUpRight />
      </a>
    </>
  );
}
