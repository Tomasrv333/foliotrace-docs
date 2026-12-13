"use client";
import { useEffect, useState } from "react";

const errors: Record<string, string> = {
  login: "Google no completó el inicio de sesión. Inténtalo de nuevo.",
  identidad: "La cuenta no devolvió un correo. Usa una cuenta de Google con correo.",
};

export default function SignIn() {
  const [href, setHref] = useState("/api/app/auth/login?returnUrl=%2F");
  const [error, setError] = useState("");
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const back = params.get("volver");
    if (back?.startsWith("/") && !back.startsWith("//"))
      setHref("/api/app/auth/login?returnUrl=" + encodeURIComponent(back));
    setError(errors[params.get("error") ?? ""] ?? "");
  }, []);
  return (
    <main className="card">
      <svg className="logo" viewBox="0 0 28 28" aria-hidden="true">
        <path fill="currentColor" d="M2 6 24 1v6L2 12zm0 9 19-4.4v6L2 21zm0 9 10-2.4v4L2 28z" />
      </svg>
      <h1>Entrar a FolioTrace</h1>
      <p>Cada espacio es privado. Entras con tu cuenta de Google y accedes a los espacios a los que te invitaron.</p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <a className="primary" href={href}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3zM12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22zm-5.6-8a6 6 0 0 1 0-3.9V7.5H3.1a10 10 0 0 0 0 9zM12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.5L6.4 10C7.2 7.8 9.4 6 12 6z" />
        </svg>
        Continuar con Google
      </a>
      <small>Sin invitación aceptada no verás ningún espacio.</small>
    </main>
  );
}
