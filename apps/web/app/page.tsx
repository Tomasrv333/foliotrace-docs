"use client";
import {useState} from "react";
import {Search, FileText, Sheet,ImageIcon} from "lucide-react";

const docs=[
 ["Política de gastos","Biblioteca propia","PDF",FileText],
 ["Presupuesto anual","Carpeta local","XLSX",Sheet],
 ["Manual de bienvenida","Google Drive","DOCX",FileText],
 ["Plano de oficinas","Biblioteca propia","PNG",ImageIcon]
] as const;

export default function Library(){
 const [query,set]=useState("");
 const matches=docs.filter(row=>row.slice(0,3).join(" ").toLowerCase().includes(query.trim().toLowerCase()));
 return <>
  <small>Estudio Norte / Datos de ejemplo</small>
  <h1>Biblioteca</h1>
  <label className="field"><Search/><input type="search" aria-label="Buscar documentos" placeholder="Buscar por nombre, fuente o formato" value={query} onChange={e=>set(e.target.value)}/></label>
  <h2 aria-live="polite">Documentos ({matches.length})</h2>
  {matches.map(([title,source,type,Icon])=><article className="row" key={title}>
    <span data-type={type}><Icon/></span><div><b>{title}</b><p>{source} · {type}</p></div>
    <em>Disponible</em>
  </article>)}
  {!matches.length&&<p>Sin resultados. Prueba con otra búsqueda.</p>}
 </>;
}
