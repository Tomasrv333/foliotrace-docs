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


/**
 * Reads a server-sent event stream (H4 chat). Stops at message.completed or message.failed, when
 * `until` returns true, or when the server closes the stream. onEvent may await (e.g. to revoke).
 */
export async function readEvents(client, path, { lastEventId, until = () => false, onEvent, timeout = 240000 } = {}) {
  const headers = { accept: "text/event-stream" };
  if (lastEventId !== undefined) headers["last-event-id"] = String(lastEventId);
  const res = await client.raw(API + path, { headers, signal: AbortSignal.timeout(timeout) });
  if (res.status !== 200) return { status: res.status, events: [], closed: true, terminal: false };
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "", terminal = false, stopped = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const e = {};
      for (const line of block.split("\n")) {
        const i = line.indexOf(":");
        const [k, v] = [line.slice(0, i), line.slice(i + 1).trimStart()];
        if (k === "id") e.id = Number(v);
        else if (k === "event") e.type = v;
        else if (k === "data") e.data = JSON.parse(v);
      }
      events.push(e);
      if (onEvent) await onEvent(e, events);
      if (e.type === "message.completed" || e.type === "message.failed") terminal = true;
      if (terminal || until(e, events)) { stopped = true; break; }
    }
    if (stopped) { await reader.cancel().catch(() => {}); break; }
  }
  return { status: 200, events, terminal, closed: !stopped };
}

/** Waits for an ingestion job to finish. */
export async function waitJob(client, space, job, timeout = 180000) {
  const until = Date.now() + timeout;
  for (;;) {
    const r = await client.get(`/spaces/${space}/jobs/${job}`);
    if (["done", "error", "revoked"].includes(r.data.state)) return r.data;
    assert(Date.now() < until, `job ${job} still ${r.data.state}`);
    await new Promise((res) => setTimeout(res, 300));
  }
}

/** Upload session with its bytes received (not completed). */
export async function stage(client, space, bytes, filename, extra = {}) {
  const s = await client.call("POST", `/spaces/${space}/uploads`, { filename, size: bytes.length, ...extra });
  assert.equal(s.status, 201, JSON.stringify(s.data));
  const put = await client.put(new URL(s.data.url, API).pathname.replace("/api/app", ""), bytes, s.data.headers.contentType);
  assert.equal(put.status, 200, JSON.stringify(put.data));
  return s.data;
}

/** Uploads through the library and waits until the version is ready. */
export async function upload(client, space, bytes, filename, extra = {}) {
  const s = await stage(client, space, bytes, filename, extra);
  const done = await client.call("POST", `/spaces/${space}/uploads/${s.upload}/complete`);
  assert.equal(done.status, 202, JSON.stringify(done.data));
  if (done.data.job) assert.equal((await waitJob(client, space, done.data.job)).state, "done");
  return done.data;
}
