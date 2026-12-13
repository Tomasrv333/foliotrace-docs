#!/usr/bin/env node
// Example external consumer of FolioTrace's API (/api/v1), with no dependencies (Node 20+).
// It authenticates as a service identity (OAuth 2.0 client credentials), keeps the short-lived
// token until it expires, follows cursors and honours 429 Retry-After.
//
//   export FOLIO_URL=http://127.0.0.1:3000        # web origin (proxies /api) or the API itself
//   export FOLIO_CLIENT_ID=... FOLIO_CLIENT_SECRET=fts_...
//   node examples/consumer/consumer.mjs documents             # intranet/ERP: list documents
//   node examples/consumer/consumer.mjs document <id>         # one document and its versions
//   node examples/consumer/consumer.mjs search "¿Qué plazo tengo para registrar gastos?"
//
// The client id and secret come from Administración (owners) or from the operator command
// `service-client` (see docs/runbook.md). Never commit them.

export class FolioClient {
  constructor({ url = process.env.FOLIO_URL, clientId = process.env.FOLIO_CLIENT_ID,
    clientSecret = process.env.FOLIO_CLIENT_SECRET, scope, audience = "foliotrace-api-v1", fetchImpl = fetch } = {}) {
    if (!url || !clientId || !clientSecret) throw new Error("FOLIO_URL, FOLIO_CLIENT_ID and FOLIO_CLIENT_SECRET are required");
    Object.assign(this, { url: url.replace(/\/$/, ""), clientId, clientSecret, scope, audience, fetch: fetchImpl });
    this.token = null;
  }

  async authenticate() {
    const body = new URLSearchParams({ grant_type: "client_credentials", audience: this.audience });
    if (this.scope) body.set("scope", this.scope);
    const basic = Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString("base64");
    const res = await this.fetch(`${this.url}/api/v1/oauth/token`, {
      method: "POST", headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" }, body,
    });
    const data = await res.json();
    if (res.status !== 200) throw Object.assign(new Error(`token: ${data.error}`), { status: res.status, code: data.error });
    // Renew 30 s before it expires.
    this.token = { value: data.access_token, until: Date.now() + (data.expires_in - 30) * 1000, scope: data.scope };
    return this.token;
  }

  async request(method, path, body, { retries = 3 } = {}) {
    for (let attempt = 0; ; attempt++) {
      if (!this.token || Date.now() >= this.token.until) await this.authenticate();
      const res = await this.fetch(`${this.url}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token.value}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401 && attempt < retries) { this.token = null; continue; }
      if (res.status === 429 && attempt < retries) {
        await new Promise((r) => setTimeout(r, Number(res.headers.get("retry-after") ?? 1) * 1000));
        continue;
      }
      if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${data.error}`), { status: res.status, code: data.error });
      return data;
    }
  }

  /** All documents the client may read, following the cursor. */
  async *documents({ pageSize = 50 } = {}) {
    let cursor = null;
    do {
      const page = await this.request("GET", `/documents?limit=${pageSize}${cursor ? `&cursor=${cursor}` : ""}`);
      yield* page.items;
      cursor = page.nextCursor;
    } while (cursor);
  }

  document(id) { return this.request("GET", `/documents/${id}`); }

  /** Search with citations. insufficient=true means there is no evidence: do not answer. */
  search(query, source) { return this.request("POST", "/search", { query, ...(source ? { source } : {}) }); }
}

async function main([command, ...args]) {
  const client = new FolioClient();
  if (command === "documents") {
    for await (const d of client.documents()) console.log(`${d.id}  ${d.title}  (${d.activeVersion.format}, ${d.origin.name})`);
  } else if (command === "document") {
    console.log(JSON.stringify(await client.document(args[0]), null, 2));
  } else if (command === "search") {
    const r = await client.search(args.join(" "));
    if (r.insufficient) console.log("Sin evidencia suficiente en los documentos autorizados.");
    for (const hit of r.results)
      console.log(`[${hit.similarity}] ${hit.title} p.${hit.citation.page}: ${hit.text.slice(0, 160)}\n  cita ${JSON.stringify(hit.citation)}`);
  } else {
    console.error("usage: consumer.mjs documents | document <id> | search <question>");
    process.exitCode = 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
