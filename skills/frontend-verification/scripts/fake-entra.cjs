// fake-entra.cjs: answer Microsoft Entra ID (login.microsoftonline.com) inside the browser,
// so an MSAL app signs in without network access or real credentials.
//
// It fakes the protocol, not MSAL's cache: OpenID discovery, instance discovery, the
// /authorize redirect (returns a code to the app's redirect_uri) and /token (returns
// unsigned id/access tokens built from the given claims). MSAL in the browser does not
// verify token signatures, so it accepts them. Backends DO verify them: mock the API too.
//
// Usage from a playwright-core script:
//   const { installFakeEntra } = require("./fake-entra.cjs");
//   await installFakeEntra(context, { claims: { roles: ["Admin"] } });
const crypto = require("crypto");

const b64url = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
// Unsigned JWT ("alg": "none" is rejected by some parsers, so use RS256 with a dummy signature)
const jwt = (payload) => `${b64url({ alg: "RS256", typ: "JWT", kid: "fake-entra" })}.${b64url(payload)}.${b64url("fake-signature")}`;

const DEFAULT_USER = {
  oid: "00000000-0000-0000-0000-000000000001",
  name: "Test User",
  preferred_username: "test.user@example.com",
  roles: [],
};

/**
 * @param {import('playwright-core').BrowserContext} context
 * @param {{ claims?: object, accessTokenClaims?: object }} [options]
 *   claims: extra/overriding ID-token claims (name, preferred_username, roles, custom claims).
 *   accessTokenClaims: extra claims for access tokens only.
 * @returns {{ requests: string[] }} log of faked endpoints, for debugging.
 */
async function installFakeEntra(context, options = {}) {
  const user = { ...DEFAULT_USER, ...(options.claims || {}) };
  const codes = new Map(); // code -> { nonce, clientId }
  const log = [];

  await context.route(/^https:\/\/login\.(microsoftonline\.com|microsoft\.com|windows\.net)\//, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const parts = url.pathname.split("/").filter(Boolean); // [tenant, ...]
    const tenant = parts[0] === "common" || parts[0] === "organizations" ? user.tid || "00000000-0000-0000-0000-00000000000t" : parts[0];
    const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
    const base = `https://login.microsoftonline.com/${tenant}`;
    const json = (body, status = 200) =>
      route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
    log.push(`${req.method()} ${url.pathname}`);

    if (req.method() === "OPTIONS") {
      return route.fulfill({
        status: 204,
        headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "GET,POST,OPTIONS" },
      });
    }

    // Instance discovery (MSAL asks which clouds are known)
    if (url.pathname.endsWith("/discovery/instance")) {
      return json({
        tenant_discovery_endpoint: `${base}/v2.0/.well-known/openid-configuration`,
        "api-version": "1.1",
        metadata: [{ preferred_network: "login.microsoftonline.com", preferred_cache: "login.windows.net", aliases: ["login.microsoftonline.com", "login.windows.net", "login.microsoft.com"] }],
      });
    }

    // OpenID configuration
    if (url.pathname.endsWith("/.well-known/openid-configuration")) {
      return json({
        issuer,
        authorization_endpoint: `${base}/oauth2/v2.0/authorize`,
        token_endpoint: `${base}/oauth2/v2.0/token`,
        end_session_endpoint: `${base}/oauth2/v2.0/logout`,
        jwks_uri: `${base}/discovery/v2.0/keys`,
        response_modes_supported: ["query", "fragment", "form_post"],
        response_types_supported: ["code", "id_token", "code id_token", "id_token token"],
        scopes_supported: ["openid", "profile", "email", "offline_access"],
        subject_types_supported: ["pairwise"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
        claims_supported: ["sub", "iss", "aud", "exp", "iat", "nonce", "name", "preferred_username", "oid", "tid"],
        tenant_region_scope: "EU",
        cloud_instance_name: "microsoftonline.com",
        http_logout_supported: true,
        frontchannel_logout_supported: true,
      });
    }

    if (url.pathname.endsWith("/discovery/v2.0/keys")) return json({ keys: [] });

    // Interactive sign-in: skip the login page and return a code to the app
    if (url.pathname.endsWith("/oauth2/v2.0/authorize")) {
      const p = url.searchParams;
      const code = crypto.randomUUID();
      codes.set(code, { nonce: p.get("nonce"), clientId: p.get("client_id") });
      const params = new URLSearchParams({ code, state: p.get("state") || "", client_info: b64url({ uid: user.oid, utid: tenant }) });
      const redirect = new URL(p.get("redirect_uri"));
      if (p.get("response_mode") === "query") redirect.search = params.toString();
      else redirect.hash = params.toString();
      return route.fulfill({ status: 302, headers: { location: redirect.toString() } });
    }

    // Token endpoint: authorization_code and refresh_token grants
    if (url.pathname.endsWith("/oauth2/v2.0/token")) {
      const body = new URLSearchParams(req.postData() || "");
      const clientId = body.get("client_id");
      const pending = codes.get(body.get("code")) || {};
      const scopes = (body.get("scope") || "openid").split(" ");
      // Audience: the resource of a custom scope ("<appId>/.default" -> appId), else Graph
      const resourceScope = scopes.find((s) => s.includes("/"));
      const aud = resourceScope ? resourceScope.replace(/\/[^/]*$/, "").replace(/^api:\/\//, "") : "00000003-0000-0000-c000-000000000000";
      const now = Math.floor(Date.now() / 1000);
      const common = { iss: issuer, tid: tenant, iat: now, nbf: now, exp: now + 3600, sub: user.oid, ...user };
      return json({
        token_type: "Bearer",
        scope: scopes.filter((s) => !["openid", "profile", "offline_access"].includes(s)).join(" ") || "openid",
        expires_in: 3600,
        ext_expires_in: 3600,
        access_token: jwt({ ...common, aud, scp: scopes.join(" "), ...(options.accessTokenClaims || {}) }),
        refresh_token: `fake-refresh-${crypto.randomUUID()}`,
        id_token: jwt({ ...common, aud: clientId || pending.clientId, nonce: pending.nonce, ver: "2.0" }),
        client_info: b64url({ uid: user.oid, utid: tenant }),
      });
    }

    // Logout: go back to post_logout_redirect_uri
    if (url.pathname.endsWith("/oauth2/v2.0/logout")) {
      const target = url.searchParams.get("post_logout_redirect_uri");
      return target ? route.fulfill({ status: 302, headers: { location: target } }) : route.fulfill({ status: 200, body: "logged out" });
    }

    return json({ error: "fake_entra_unhandled", path: url.pathname }, 404);
  });

  return { requests: log };
}

module.exports = { installFakeEntra };
