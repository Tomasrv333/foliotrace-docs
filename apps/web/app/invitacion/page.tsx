"use client";
import { useEffect, useState } from "react";
import { ApiError, api, describe, roleNames } from "../api";
import { SPACE_KEY } from "../session";

const KEY = "folio.invitation";

export default function AcceptInvitation() {
  const [status, setStatus] = useState("Comprobando la invitación…");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // The token travels in the fragment so it never reaches server logs; keep it only for this tab.
    const fromHash = location.hash.slice(1);
    if (fromHash) {
      sessionStorage.setItem(KEY, fromHash);
      history.replaceState(null, "", location.pathname);
    }
    const token = sessionStorage.getItem(KEY);
    if (!token) {
      setFailed(true);
      setStatus("Abre el enlace completo que recibiste.");
      return;
    }
    api<{ space: string; role: string }>("/invitations/accept", { method: "POST", body: { token } })
      .then(({ space, role }) => {
        sessionStorage.removeItem(KEY);
        localStorage.setItem(SPACE_KEY, space);
        setStatus(`Listo. Entraste como ${roleNames[role]}.`);
        location.assign("/");
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          location.assign("/api/app/auth/login?returnUrl=%2Finvitacion");
          return;
        }
        sessionStorage.removeItem(KEY);
        setFailed(true);
        setStatus(describe(e));
      });
  }, []);
  return (
    <main className="card">
      <h1>Invitación</h1>
      <p role={failed ? "alert" : "status"}>{status}</p>
      {failed && (
        <a className="secondary" href="/">
          Ir a mis espacios
        </a>
      )}
    </main>
  );
}
