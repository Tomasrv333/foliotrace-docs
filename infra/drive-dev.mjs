// Simulated Google Drive for local development and CI. Never use it in production.
// It implements the subset of Google's APIs that the FolioTrace Drive connector uses, with the same
// paths and payloads, so the API adapter is the one that talks to Google with real credentials:
//   OAuth 2.0 authorization code with PKCE (S256), refresh tokens and revocation;
//   userinfo (email of the linked account);
//   Drive v3 files.get (metadata and alt=media) and files.export;
//   drive.file semantics: a token only reads files the person chose in the picker.
// It also serves a picker page that answers like Google Picker (postMessage with action "picked").
//   node infra/drive-dev.mjs          (listens on 127.0.0.1:5091)
// The account is chosen with login_hint=<email>; without it, a small form asks for one. Each account
// starts with fictitious files from evals/ (a Google Doc, a Google Sheet, a PDF and a presentation).
// /dev/* routes let tests add revisions, trash files, revoke grants and simulate an outage.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha = (text) => createHash("sha256").update(text).digest();
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
const EXPORTS = {
  "application/vnd.google-apps.document": DOCX,
  "application/vnd.google-apps.spreadsheet": XLSX,
  "application/vnd.google-apps.presentation": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const evalsFile = (name) => {
  try {
    return readFileSync(join(root, "evals", name));
  } catch {
    return Buffer.from("fixture missing: " + name);
  }
};

/** Fictitious starting files for every account. Native Docs and Sheets keep their export bytes. */
const seed = () => [
  { name: "Contrato de servicios", mimeType: "application/vnd.google-apps.document", content: evalsFile("h2.2/contrato.docx") },
  { name: "Costos del trimestre", mimeType: "application/vnd.google-apps.spreadsheet", content: evalsFile("h2.2/costos.xlsx") },
  { name: "Política de gastos.pdf", mimeType: "application/pdf", content: evalsFile("v1.pdf") },
  { name: "Presentación comercial", mimeType: "application/vnd.google-apps.presentation", content: Buffer.from("slides") },
];

export function startDrive({
  port = Number(process.env.DRIVE_PORT ?? 5091),
  clientId = process.env.DRIVE_CLIENT_ID ?? "folio-drive-dev",
  clientSecret = process.env.DRIVE_CLIENT_SECRET ?? "folio-drive-dev-secret",
  redirectUris = (process.env.DRIVE_REDIRECT_URIS ?? "http://127.0.0.1:3000/api/app/sources/drive/callback").split(","),
  apiKey = process.env.DRIVE_API_KEY ?? "folio-drive-dev-key",
} = {}) {
  const base = `http://127.0.0.1:${port}`;
  const codes = new Map(); // code -> grant
  const refresh = new Map(); // refresh token -> { email, scope, revoked }
  const access = new Map(); // access token -> { email, scope, refresh, expires }
  const files = new Map(); // id -> file
  const granted = new Map(); // email -> Set(file id) (drive.file)
  const seeded = new Set();
  const state = { outage: false };
  const log = [];

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body));
  };
  const googleError = (res, status, message, reason) =>
    json(res, status, { error: { code: status, message, errors: [{ message, reason }] } });
  const body = async (req) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    return raw;
  };

  function upsertFile({ id, owner, name, mimeType, content, trashed = false, canDownload = true }) {
    const now = new Date().toISOString();
    const existing = id && files.get(id);
    if (existing) {
      if (name) existing.name = name;
      if (content) {
        existing.content = Buffer.from(content);
        existing.version += 1;
        existing.headRevisionId = b64url(randomBytes(9));
      }
      existing.trashed = trashed ?? existing.trashed;
      existing.canDownload = canDownload ?? existing.canDownload;
      existing.modifiedTime = now;
      return existing;
    }
    const file = {
      id: id ?? b64url(randomBytes(15)),
      owner,
      name,
      mimeType,
      content: Buffer.from(content),
      version: 1,
      headRevisionId: b64url(randomBytes(9)),
      modifiedTime: now,
      trashed,
      canDownload,
    };
    files.set(file.id, file);
    return file;
  }

  function ensureSeed(email) {
    if (seeded.has(email)) return;
    seeded.add(email);
    for (const f of seed()) upsertFile({ ...f, owner: email });
  }

  const native = (f) => f.mimeType.startsWith("application/vnd.google-apps.");
  const metadata = (f) => ({
    kind: "drive#file",
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    // Drive reports size, md5 and head revision only for binary files; native files have a version.
    ...(native(f) ? {} : { size: String(f.content.length), md5Checksum: createHash("md5").update(f.content).digest("hex"), headRevisionId: f.headRevisionId }),
    version: String(f.version),
    modifiedTime: f.modifiedTime,
    trashed: f.trashed,
    webViewLink: `${base}/file/d/${f.id}/view`,
    capabilities: { canDownload: f.canDownload },
  });
  const pickerDoc = (f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    url: `${base}/file/d/${f.id}/view`,
    lastEditedUtc: Date.parse(f.modifiedTime),
    ...(native(f) ? {} : { sizeBytes: f.content.length }),
  });

  function bearer(req) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    const grant = token && access.get(token);
    if (!grant || grant.expires < Date.now() || refresh.get(grant.refresh)?.revoked) return null;
    return grant;
  }

  async function clientAuth(req, form) {
    let [id, secret] = [form.client_id, form.client_secret];
    const basic = req.headers.authorization?.match(/^Basic (.+)$/);
    if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
    return id === clientId && secret === clientSecret;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    const path = url.pathname;
    try {
      // Test controls. Loopback only, like the rest of the simulator.
      if (path.startsWith("/dev/")) {
        const input = req.method === "POST" ? JSON.parse((await body(req)) || "{}") : {};
        if (path === "/dev/outage") {
          state.outage = !!input.on;
          return json(res, 200, state);
        }
        if (path === "/dev/files" && req.method === "POST") {
          if (input.owner) ensureSeed(input.owner);
          const file = upsertFile({
            ...input,
            content: input.contentBase64 ? Buffer.from(input.contentBase64, "base64") : input.content ? Buffer.from(input.content) : undefined,
          });
          return json(res, 200, metadata(file));
        }
        if (path === "/dev/files" && req.method === "GET") {
          const email = url.searchParams.get("owner");
          if (email) ensureSeed(email);
          return json(res, 200, [...files.values()].filter((f) => !email || f.owner === email).map(metadata));
        }
        if (path === "/dev/revoke-all" && req.method === "POST") {
          for (const [, r] of refresh) if (!input.email || r.email === input.email) r.revoked = true;
          return json(res, 200, { revoked: true });
        }
        if (path === "/dev/log") return json(res, 200, log);
        return json(res, 404, { error: "not_found" });
      }
      if (state.outage) {
        log.push({ path, outage: true });
        return googleError(res, 503, "The service is currently unavailable.", "backendError");
      }

      if (path === "/o/oauth2/v2/auth") {
        const q = Object.fromEntries(url.searchParams);
        log.push({ endpoint: "authorize", client_id: q.client_id, scope: q.scope, access_type: q.access_type });
        if (q.client_id !== clientId || !redirectUris.includes(q.redirect_uri))
          return json(res, 400, { error: "redirect_uri_mismatch" });
        if (q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge || !q.state)
          return json(res, 400, { error: "invalid_request" });
        if (!q.login_hint) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          const hidden = Object.entries(q)
            .map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">`)
            .join("");
          return res.end(`<!doctype html><meta charset="utf-8"><title>Google Drive simulado</title>
<form method="get"><p>Google Drive simulado. Solo para desarrollo. FolioTrace pide ver los archivos que elijas.</p>${hidden}
<label>Cuenta de Google <input name="login_hint" type="email" required></label><button>Permitir</button></form>`);
        }
        const code = b64url(randomBytes(24));
        codes.set(code, { ...q, email: q.login_hint.toLowerCase(), expires: Date.now() + 60_000 });
        const back = new URL(q.redirect_uri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", q.state);
        back.searchParams.set("scope", q.scope);
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }

      if (path === "/token" && req.method === "POST") {
        const form = Object.fromEntries(new URLSearchParams(await body(req)));
        log.push({ endpoint: "token", grant_type: form.grant_type });
        if (!(await clientAuth(req, form))) return json(res, 401, { error: "invalid_client" });
        let email, scope, refreshToken;
        if (form.grant_type === "authorization_code") {
          const grant = codes.get(form.code);
          codes.delete(form.code); // single use
          if (!grant || grant.expires < Date.now()) return json(res, 400, { error: "invalid_grant" });
          if (form.redirect_uri !== grant.redirect_uri) return json(res, 400, { error: "invalid_grant", error_description: "redirect_uri" });
          if (!form.code_verifier || b64url(sha(form.code_verifier)) !== grant.code_challenge)
            return json(res, 400, { error: "invalid_grant", error_description: "pkce" });
          email = grant.email;
          scope = grant.scope;
          ensureSeed(email);
          if (grant.access_type === "offline") {
            refreshToken = "1//" + b64url(randomBytes(24));
            refresh.set(refreshToken, { email, scope, revoked: false });
          }
        } else if (form.grant_type === "refresh_token") {
          const r = refresh.get(form.refresh_token);
          if (!r || r.revoked) return json(res, 400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
          ({ email, scope } = r);
          refreshToken = form.refresh_token;
        } else return json(res, 400, { error: "unsupported_grant_type" });
        const token = "ya29." + b64url(randomBytes(24));
        const ttl = Number(process.env.DRIVE_TOKEN_SECONDS ?? 3599);
        access.set(token, { email, scope, refresh: refreshToken, expires: Date.now() + ttl * 1000 });
        return json(res, 200, {
          access_token: token,
          expires_in: ttl,
          token_type: "Bearer",
          scope,
          ...(form.grant_type === "authorization_code" && refreshToken ? { refresh_token: refreshToken } : {}),
        });
      }

      if (path === "/revoke" && req.method === "POST") {
        const token = new URLSearchParams(await body(req)).get("token") ?? url.searchParams.get("token");
        log.push({ endpoint: "revoke" });
        const r = refresh.get(token) ?? refresh.get(access.get(token)?.refresh);
        if (!r) return json(res, 400, { error: "invalid_token" });
        r.revoked = true;
        return json(res, 200, {});
      }

      if (path === "/v1/userinfo") {
        const grant = bearer(req);
        if (!grant) return json(res, 401, { error: "invalid_token" });
        return json(res, 200, { sub: sha(grant.email).toString("hex").slice(0, 21), email: grant.email, email_verified: true });
      }

      // Picker: the page lists the account's files; choosing grants drive.file access to them.
      if (path === "/picker") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "frame-ancestors http://127.0.0.1:3000 http://localhost:3000" });
        return res.end(pickerPage());
      }
      if (path === "/picker/files") {
        const grant = bearer(req);
        if (!grant || url.searchParams.get("key") !== apiKey) return json(res, 401, { error: "invalid_token" });
        ensureSeed(grant.email);
        return json(res, 200, [...files.values()].filter((f) => f.owner === grant.email && !f.trashed).map(pickerDoc));
      }
      if (path === "/picker/select" && req.method === "POST") {
        const grant = bearer(req);
        if (!grant || url.searchParams.get("key") !== apiKey) return json(res, 401, { error: "invalid_token" });
        const { ids = [] } = JSON.parse((await body(req)) || "{}");
        const set = granted.get(grant.email) ?? new Set();
        const docs = [];
        for (const id of ids) {
          const f = files.get(id);
          if (!f || f.owner !== grant.email) continue;
          set.add(id);
          docs.push(pickerDoc(f));
        }
        granted.set(grant.email, set);
        log.push({ endpoint: "picker", picked: docs.length });
        return json(res, 200, { action: "picked", docs });
      }

      const match = path.match(/^\/drive\/v3\/files\/([A-Za-z0-9_-]+)(\/export)?$/);
      if (match) {
        const grant = bearer(req);
        if (!grant) return googleError(res, 401, "Request had invalid authentication credentials.", "authError");
        if (!grant.scope?.split(" ").includes(DRIVE_FILE)) return googleError(res, 403, "Insufficient Permission", "insufficientPermissions");
        const f = files.get(match[1]);
        // drive.file: files not chosen in the picker look like they do not exist.
        if (!f || f.owner !== grant.email || !granted.get(grant.email)?.has(f.id))
          return googleError(res, 404, `File not found: ${match[1]}.`, "notFound");
        log.push({ endpoint: match[2] ? "export" : url.searchParams.get("alt") === "media" ? "media" : "get", id: f.id });
        if (match[2]) {
          const want = url.searchParams.get("mimeType");
          if (!native(f)) return googleError(res, 403, "Export only supports Docs Editors files.", "fileNotExportable");
          if (want !== EXPORTS[f.mimeType] || f.mimeType.endsWith("presentation"))
            return googleError(res, 400, "The requested conversion is not supported.", "badRequest");
          res.writeHead(200, { "content-type": want });
          return res.end(f.content);
        }
        if (url.searchParams.get("alt") === "media") {
          if (native(f)) return googleError(res, 403, "Only files with binary content can be downloaded. Use Export with Docs Editors files.", "fileNotDownloadable");
          if (!f.canDownload) return googleError(res, 403, "The user has not granted the app read access to the file.", "cannotDownloadFile");
          res.writeHead(200, { "content-type": f.mimeType, "content-length": f.content.length });
          return res.end(f.content);
        }
        return json(res, 200, metadata(f));
      }
      if (path.startsWith("/file/d/")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end("<!doctype html><meta charset=utf-8><title>Drive simulado</title><p>Original en Google Drive simulado.</p>");
      }
      return json(res, 404, { error: "not_found" });
    } catch (e) {
      return json(res, 500, { error: "internal", detail: String(e) });
    }
  });

  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () =>
      resolve({ base, log, state, close: () => server.close(), upsertFile, files, granted }),
    ),
  );
}

/** Minimal stand-in for Google Picker. Answers the opener or parent like Picker's callback. */
function pickerPage() {
  return `<!doctype html><html lang="es"><meta charset="utf-8"><title>Elegir archivos · Drive simulado</title>
<style>body{font:14px system-ui,sans-serif;margin:0;padding:16px;color:#1f2328}h1{font-size:16px;margin:0 0 4px}
p{color:#59636e;margin:0 0 12px}ul{list-style:none;margin:0 0 12px;padding:0}li{border-bottom:1px solid #d1d9e0}
label{display:flex;gap:8px;align-items:center;padding:8px 0}small{color:#59636e;margin-left:auto}
button{font:inherit;padding:6px 12px;margin-right:8px}</style>
<h1>Google Drive simulado</h1><p>Elige los archivos que FolioTrace podrá leer. Solo para desarrollo.</p>
<ul id="files" aria-label="Archivos de Drive"></ul>
<button id="select" disabled>Seleccionar</button><button id="cancel">Cancelar</button>
<script>
const q = new URLSearchParams(location.search);
const token = q.get("token"), key = q.get("key"), origin = q.get("origin");
const target = window.opener || window.parent;
const send = (data) => target.postMessage(data, origin);
const kinds = {"application/vnd.google-apps.document":"Documento de Google","application/vnd.google-apps.spreadsheet":"Hoja de cálculo de Google","application/vnd.google-apps.presentation":"Presentación de Google","application/pdf":"PDF"};
fetch("/picker/files?key=" + encodeURIComponent(key), { headers: { authorization: "Bearer " + token } })
  .then((r) => r.ok ? r.json() : Promise.reject(r.status))
  .then((files) => {
    const list = document.getElementById("files");
    for (const f of files) {
      const li = document.createElement("li");
      li.innerHTML = '<label><input type="checkbox"><span></span><small></small></label>';
      li.querySelector("input").value = f.id;
      li.querySelector("span").textContent = f.name;
      li.querySelector("small").textContent = kinds[f.mimeType] || f.mimeType;
      list.append(li);
    }
    list.addEventListener("change", () => {
      document.getElementById("select").disabled = !list.querySelector("input:checked");
    });
  })
  .catch(() => send({ action: "error" }));
document.getElementById("cancel").onclick = () => send({ action: "cancel" });
document.getElementById("select").onclick = async () => {
  const ids = [...document.querySelectorAll("input:checked")].map((i) => i.value);
  const r = await fetch("/picker/select?key=" + encodeURIComponent(key), {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ ids }),
  });
  send(r.ok ? await r.json() : { action: "error" });
};
</script></html>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { base } = await startDrive();
  console.log(`Google Drive simulado en ${base}`);
}
