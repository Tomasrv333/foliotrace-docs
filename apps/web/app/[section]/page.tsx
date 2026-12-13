import { notFound } from "next/navigation";

// Sections whose data arrives in later milestones. Access is still checked by the shell.
const pages = new Map([
  ["fuentes", ["Fuentes", "Biblioteca propia está activa en cada espacio. Google Drive y la carpeta local se conectan en H2.3.", ["Biblioteca propia", "Google Drive · H2.3", "Carpeta local · H2.3"]]],
  ["carpetas", ["Carpetas", "La organización por carpetas llega con la carga de documentos en H2.1.", []]],
  ["actividad", ["Actividad", "El estado de importación e ingestión se mostrará aquí desde H2.1.", []]],
] as const);

export function generateStaticParams() {
  return Array.from(pages.keys(), (section) => ({ section }));
}

export default async function Section({ params }: { params: Promise<{ section: string }> }) {
  const data = pages.get((await params).section as "fuentes");
  if (!data) notFound();
  const [title, note, rows] = data;
  return (
    <>
      <h1>{title}</h1>
      <p className="lead">{note}</p>
      {rows.map((name) => (
        <article className="row" key={name}>
          {name}
        </article>
      ))}
    </>
  );
}
