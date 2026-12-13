"use client";
import Link from "next/link";
import {usePathname} from "next/navigation";
import {useState} from "react";
import {Layers,Library,Folder,Activity,Database,Tags,SlidersHorizontal,MessagesSquare,X,Menu,Sparkles,ArrowUp} from "lucide-react";

const routes = [
  ["/","Biblioteca",Library], ["/carpetas","Carpetas",Folder],
  ["/actividad","Actividad",Activity], ["/fuentes","Fuentes",Database],
  ["/catalogos","Catálogos",Tags], ["/parametros","Parámetros",SlidersHorizontal]
] as const;

export default function Shell({children}:{children:React.ReactNode}) {
  const path=usePathname();
  const [panel,set]=useState("");
  return <div className="shell" onKeyDown={e=>{if(e.key==="Escape")set("")}}>
    <header><button aria-label="Menú" onClick={()=>set("menu")}><Menu/></button>
      <strong>FolioTrace</strong><button aria-label="Chat" onClick={()=>set("chat")}><MessagesSquare/></button></header>
    <aside className={panel==="menu"?"open":""}>
      <strong><Layers/> FolioTrace <Close hide={()=>set("")}/></strong>
      <small>Espacio de trabajo</small>
      {routes.map(([url,name,Icon],i)=><div key={url}>
        {i===3&&<small>Administración</small>}
        <Link href={url} aria-current={path===url?"page":undefined} onClick={()=>set("")}><Icon/>{name}</Link>
      </div>)}
      <footer><b>Estudio Norte</b><br/>Lector · Demostración</footer>
    </aside>
    <main>{children}</main>
    <section aria-label="Asistente" className={panel==="chat"?"open":""}>
      <strong><Sparkles/> Asistente <Close hide={()=>set("")}/></strong>
      <p>Biblioteca completa · Ejemplo</p>
      <blockquote>¿Cuántos días tengo para registrar un gasto?</blockquote>
      <article>El plazo es de <b>15 días</b> desde la fecha de compra.</article>
      <p>Política de gastos · v2 · pág. 1</p>
      <footer>Chat de demostración
        <div className="field">Pregunta a tus documentos <ArrowUp/></div>
      </footer>
    </section>
  </div>;
}
function Close({hide}:{hide:()=>void}) {
  return <button aria-label="Cerrar" onClick={hide}><X/></button>;
}
