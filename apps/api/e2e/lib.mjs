// Shared helpers for the end-to-end checks (h1.mjs, h2.mjs): environment, commands and a
// browser-like client with its own cookie jar that signs in through the simulated OIDC issuer.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";

export const API = process.env.FOLIO_API ?? "http://127.0.0.1:5080";
export const ORIGIN = process.env.FOLIO_ORIGIN ?? "http://127.0.0.1:3000";
export const CLI = process.env.FOLIO_CLI ?? "dotnet run --project apps/api/Host --no-build --";
export const SEED = process.env.FOLIO_SEED ??
  "docker compose run --rm -v ./evals:/evals:ro worker python -m folio.seed --evals /evals";
export const PSQL = process.env.FOLIO_PSQL ?? "docker compose exec -T db psql -U postgres -d folio -At -v ON_ERROR_STOP=1";
export const run = (cmd) => execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] });
export const sha = (buf) => createHash("sha256").update(buf).digest("hex");


/** A browser-like client with its own cookie jar. */
export class Client {
  constructor(email) {
    this.email = email;
    this.jar = new Map();
  }
  cookieHeader() {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  store(res) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1);
      const expired = attrs.some((a) => /expires=thu, 01 jan 1970/i.test(a.trim()));
      if (expired || value === "") this.jar.delete(name);
      else this.jar.set(name, value);
      if (name === "folio_session") this.sessionAttrs = attrs.map((a) => a.trim().toLowerCase());
    }
  }
  async raw(url, init = {}) {
    const headers = { cookie: this.cookieHeader(), ...(init.headers ?? {}) };
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    this.store(res);
    return res;
  }
  async call(method, path, body, { origin = ORIGIN } = {}) {
    const headers = {};
    if (origin) headers.origin = origin;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.raw(API + "/api/app" + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get("content-type") ?? "";
    const data = type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  get(path) { return this.call("GET", path); }
  /** Raw bytes (upload content), with the web origin like a browser fetch. */
  async put(path, bytes, type = "application/pdf") {
    const res = await this.raw(API + "/api/app" + path, { method: "PUT", headers: { origin: ORIGIN, "content-type": type }, body: bytes });
    const data = (res.headers.get("content-type") ?? "").includes("json") ? await res.json() : null;
    return { status: res.status, data };
  }
  async login() {
    let res = await this.raw(`${API}/api/app/auth/login?returnUrl=%2F&login_hint=${encodeURIComponent(this.email)}`);
    assert.equal(res.status, 302, "login challenge");
    const authorize = new URL(res.headers.get("location"));
    res = await fetch(authorize, { redirect: "manual" });
    assert.equal(res.status, 302, "issuer redirect");
    const callback = new URL(res.headers.get("location"));
    assert.equal(callback.origin + callback.pathname, `${ORIGIN}/api/app/auth/callback`);
    // The web server proxies this path to the API; call the API directly with the same path.
    res = await this.raw(API + callback.pathname + callback.search);
    assert.equal(res.status, 302, "callback");
    assert.equal(res.headers.get("location"), "/");
    assert(this.jar.has("folio_session"), "session cookie");
    return authorize;
  }
}

export const cli = (args) => JSON.parse(run(`${CLI} invite ${args}`).trim().split("\n").at(-1));
export const invite = async (owner, space, email, role, extra = {}) => {
  const r = await owner.call("POST", `/spaces/${space}/invitations`, { email, role, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
};
export const accept = (client, token) => client.call("POST", "/invitations/accept", { token });

/** Runs named checks in order and records them in report.checks. */
export const checker = (report) => async (name, fn) => {
  await fn();
  report.checks.push(name);
  console.log("ok -", name);
};
