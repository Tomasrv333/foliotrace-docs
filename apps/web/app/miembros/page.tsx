"use client";
import { useCallback, useEffect, useState } from "react";
import { Copy, UserPlus, X } from "lucide-react";
import { api, dateTime, describe, roleNames } from "../api";
import { useSession } from "../session";

type Member = { account: string; email: string; name?: string; role: string; since: string };
type Invitation = { id: string; email: string; role: string; expiresAt: string; state: string };
type Created = Invitation & { url: string };

const stateNames: Record<string, string> = {
  pending: "Pendiente",
  accepted: "Aceptada",
  expired: "Vencida",
  revoked: "Revocada",
};

export default function Members() {
  const { me, space, can } = useSession();
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [created, setCreated] = useState<Created | null>(null);
  const [message, setMessage] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("reader");
  const base = `/spaces/${space.id}`;
  const inviter = can("members.invite");

  const load = useCallback(async () => {
    try {
      setMembers(await api<Member[]>(`${base}/members`));
      if (inviter) setInvitations(await api<Invitation[]>(`${base}/invitations`));
    } catch (e) {
      setMessage(describe(e));
    }
  }, [base, inviter]);
  useEffect(() => {
    load();
  }, [load]);

  async function act(work: () => Promise<unknown>, done?: string) {
    try {
      await work();
      setMessage(done ?? "");
      await load();
    } catch (e) {
      setMessage(describe(e));
    }
  }

  return (
    <>
      <div className="heading">
        <h1>Miembros</h1>
        <span>{members.length}</span>
      </div>
      <p className="lead">
        Solo entra quien acepta una invitación de un solo uso enviada a su correo de Google.
      </p>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {can("members.invite") ? (
        <form
          className="tools inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            act(async () => {
              setCreated(await api<Created>(`${base}/invitations`, { method: "POST", body: { email, role } }));
              setEmail("");
            }, "Invitación creada.");
          }}
        >
          <label className="search">
            <UserPlus />
            <input
              type="email"
              required
              aria-label="Correo de la persona invitada"
              placeholder="correo@empresa.example"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <select className="field" aria-label="Rol de la invitación" value={role} onChange={(e) => setRole(e.target.value)}>
            {Object.entries(roleNames).map(([key, name]) => (
              <option key={key} value={key} disabled={key === "owner" && space.role !== "owner"}>
                {name}
              </option>
            ))}
          </select>
          <button className="primary">Invitar</button>
        </form>
      ) : (
        <p className="hint">Tu rol permite ver los miembros. Invitar y cambiar roles corresponde a un propietario.</p>
      )}
      {created && (
        <div className="once" role="region" aria-label="Enlace de invitación">
          <p>
            Enlace para <b>{created.email}</b> como {roleNames[created.role]}. Se muestra una sola vez y vence el{" "}
            {dateTime(created.expiresAt)}.
          </p>
          <code>{created.url}</code>
          <button className="secondary" onClick={() => navigator.clipboard?.writeText(created.url)}>
            <Copy /> Copiar
          </button>
          <button aria-label="Ocultar enlace" onClick={() => setCreated(null)}>
            <X />
          </button>
        </div>
      )}
      <div className="settings">
        {members.map((m) => (
          <div className="row setting" key={m.account}>
            <div>
              <b>{m.name || m.email}</b>
              <small>
                {m.email} · desde {dateTime(m.since)}
                {m.account === me.account.id && " · tú"}
              </small>
            </div>
            {can("roles.assign") ? (
              <select
                className="field"
                aria-label={`Rol de ${m.email}`}
                value={m.role}
                onChange={(e) =>
                  act(() => api(`${base}/members/${m.account}`, { method: "PUT", body: { role: e.target.value } }), "Rol actualizado.")
                }
              >
                {Object.entries(roleNames).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="value">{roleNames[m.role]}</span>
            )}
            {can("members.remove") && (
              <button
                className="secondary danger"
                aria-label={`Retirar a ${m.email}`}
                onClick={() => act(() => api(`${base}/members/${m.account}`, { method: "DELETE" }), "Acceso retirado.")}
              >
                Retirar
              </button>
            )}
          </div>
        ))}
      </div>
      {can("members.invite") && invitations.length > 0 && (
        <>
          <h2 className="subhead">Invitaciones</h2>
          <div className="settings">
            {invitations.map((i) => (
              <div className="row setting" key={i.id}>
                <div>
                  <b>{i.email}</b>
                  <small>
                    {roleNames[i.role]} · vence {dateTime(i.expiresAt)}
                  </small>
                </div>
                <span className="value" data-state={i.state}>
                  {stateNames[i.state]}
                </span>
                {i.state === "pending" && (
                  <button
                    className="secondary danger"
                    aria-label={`Revocar invitación de ${i.email}`}
                    onClick={() => act(() => api(`${base}/invitations/${i.id}`, { method: "DELETE" }), "Invitación revocada.")}
                  >
                    Revocar
                  </button>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </>
  );
}
