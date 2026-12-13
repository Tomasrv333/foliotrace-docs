import "./style.css";
import Shell from "./shell";

export const metadata = { title: "FolioTrace · Espacio de trabajo" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
