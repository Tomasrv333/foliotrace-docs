import { notFound } from "next/navigation";
const pages = new Map([
  [
    "fuentes",
    ["Fuentes", "Biblioteca propia", "Google Drive", "Carpeta local"],
  ],
  ["catalogos", ["Catálogos", "Tipos de documento", "Etiquetas"]],
  ["parametros", ["Parámetros", "Políticas del agente", "Límites de carga"]],
  ["carpetas", ["Carpetas", "Finanzas", "Operaciones"]],
  ["actividad", ["Actividad", "Política de gastos · Revisión 2"]],
]);
export function generateStaticParams() {
  return Array.from(pages.keys(), (section) => ({ section }));
}
export default async function Section({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const data = pages.get((await params).section);
  if (!data) notFound();
  return (
    <>
      <h1>{data[0]}</h1>
      <p>Acceso de lector · Solo lectura</p>
      {data.slice(1).map((name) => (
        <article className="row" key={name}>
          {name}
        </article>
      ))}
    </>
  );
}
