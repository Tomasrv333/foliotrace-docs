"use client";
import { createContext, useContext } from "react";

export type Space = { id: string; name: string; role: string; permissions: string[] };
export type Me = { account: { id: string; email: string; name?: string }; spaces: Space[] };
type Session = { me: Me; space: Space; can: (permission: string) => boolean };

export const SessionContext = createContext<Session | null>(null);

/** Active account and space. Permissions are a hint for the UI; the API decides. */
export function useSession() {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession outside the shell");
  return session;
}

export const SPACE_KEY = "folio.space";
