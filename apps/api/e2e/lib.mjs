// Shared helpers for the end-to-end checks (h1.mjs, h2.mjs): environment, commands and a
// browser-like client with its own cookie jar that signs in through the simulated OIDC issuer.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";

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

/** Bytes of one entry of a ZIP (DOCX/XLSX) without dependencies. */
export function zipEntry(buf, name) {
  for (let i = 0; i < buf.length - 30; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), x = buf.readUInt16LE(i + 28);
    if (buf.toString("utf8", i + 30, i + 30 + n) === name) {
      const data = buf.subarray(i + 30 + n + x, i + 30 + n + x + size);
      return method === 8 ? inflateRawSync(data) : data;
    }
  }
}
/** Rebuilds a ZIP with one entry replaced (stored, no compression). Enough for these fixtures. */
export function rezip(buf, name, data) {
  const entries = [];
  for (let i = 0; i < buf.length - 30; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8), size = buf.readUInt32LE(i + 18), n = buf.readUInt16LE(i + 26), x = buf.readUInt16LE(i + 28);
    const entry = buf.toString("utf8", i + 30, i + 30 + n);
    const raw = buf.subarray(i + 30 + n + x, i + 30 + n + x + size);
    entries.push([entry, entry === name ? data : method === 8 ? inflateRawSync(raw) : raw]);
    i += 30 + n + x + size - 1;
  }
  const crcTable = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const v of b) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const locals = [], centrals = [];
  let offset = 0;
  for (const [entry, body] of entries) {
    const fname = Buffer.from(entry), c = crc(body);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt32LE(c, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(fname.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(c, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(fname.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, fname, body); centrals.push(central, fname);
    offset += 30 + fname.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

