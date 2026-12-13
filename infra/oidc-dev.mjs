// Simulated OpenID Connect issuer for local development and CI. Never use it in production.
// It implements the subset of Google's flow that the API uses: authorization code with PKCE (S256),
// state and nonce, exact redirect URIs, RS256 ID tokens and a JWKS endpoint.
//   node infra/oidc-dev.mjs            (listens on 127.0.0.1:5090)
// The account is chosen with login_hint=<email>; without it, a small form asks for one.
// Emails starting with "unverified" get email_verified=false.
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sha = (text) => createHash("sha256").update(text).digest();

export function startIssuer({
  port = Number(process.env.OIDC_PORT ?? 5090),
  clientId = process.env.OIDC_CLIENT_ID ?? "folio-dev",
  clientSecret = process.env.OIDC_CLIENT_SECRET ?? "folio-dev-secret",
  redirectUris = (process.env.OIDC_REDIRECT_URIS ?? "http://127.0.0.1:3000/api/app/auth/callback").split(","),
} = {}) {
  const issuer = `http://127.0.0.1:${port}`;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = b64url(randomBytes(8));
  const codes = new Map();
  const log = [];

  const idToken = (claims) => {
    const header = b64url(JSON.stringify({ alg: "RS256", kid, typ: "JWT" }));
    const body = b64url(JSON.stringify(claims));
    return `${header}.${body}.${b64url(sign("sha256", Buffer.from(`${header}.${body}`), privateKey))}`;
  };

  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    if (url.pathname === "/.well-known/openid-configuration")
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["openid", "email", "profile"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
      });
    if (url.pathname === "/jwks")
      return json(res, 200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }] });
    if (url.pathname === "/authorize") {
      const q = Object.fromEntries(url.searchParams);
      log.push({ endpoint: "authorize", ...q });
      if (q.client_id !== clientId || !redirectUris.includes(q.redirect_uri))
        return json(res, 400, { error: "invalid_client_or_redirect_uri" });
      if (q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge || !q.state || !q.nonce)
        return json(res, 400, { error: "invalid_request" });
      if (!q.login_hint) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        const hidden = Object.entries(q)
          .map(([k, v]) => `<input type="hidden" name="${k}" value="${String(v).replace(/"/g, "&quot;")}">`)
          .join("");
        return res.end(`<!doctype html><meta charset="utf-8"><title>Emisor de prueba</title>
<form method="get"><p>Emisor OIDC simulado. Solo para desarrollo.</p>${hidden}
<label>Correo <input name="login_hint" type="email" required></label><button>Entrar</button></form>`);
      }
      const code = b64url(randomBytes(24));
      codes.set(code, { ...q, expires: Date.now() + 60_000 });
      const back = new URL(q.redirect_uri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.state);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = Object.fromEntries(new URLSearchParams(raw));
      let [id, secret] = [form.client_id, form.client_secret];
      const basic = req.headers.authorization?.match(/^Basic (.+)$/);
      if (basic) [id, secret] = Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent);
      log.push({ endpoint: "token", grant_type: form.grant_type, client_id: id });
      if (id !== clientId || secret !== clientSecret) return json(res, 401, { error: "invalid_client" });
      const grant = codes.get(form.code);
      codes.delete(form.code); // single use
      if (!grant || grant.expires < Date.now() || form.grant_type !== "authorization_code")
        return json(res, 400, { error: "invalid_grant" });
      if (form.redirect_uri !== grant.redirect_uri) return json(res, 400, { error: "invalid_grant", detail: "redirect_uri" });
      if (!form.code_verifier || b64url(sha(form.code_verifier)) !== grant.code_challenge)
        return json(res, 400, { error: "invalid_grant", detail: "pkce" });
      const email = grant.login_hint.toLowerCase();
      const now = Math.floor(Date.now() / 1000);
      return json(res, 200, {
        access_token: b64url(randomBytes(24)),
        token_type: "Bearer",
        expires_in: 3600,
        id_token: idToken({
          iss: issuer,
          aud: clientId,
          azp: clientId,
          sub: sha(email).toString("hex").slice(0, 21),
          email,
          email_verified: !email.startsWith("unverified"),
          name: email.split("@")[0],
          nonce: grant.nonce,
          iat: now,
          exp: now + 600,
        }),
      });
    }
    json(res, 404, { error: "not_found" });
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => resolve({ issuer, log, close: () => server.close() })),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { issuer } = await startIssuer();
  console.log(`Emisor OIDC simulado en ${issuer}`);
}
