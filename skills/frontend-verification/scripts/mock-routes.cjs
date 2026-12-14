// mock-routes.cjs: serve canned HTTP responses from a JSON file, so a frontend renders
// without its backend (or with a backend that would reject fake tokens).
//
// File format: a JSON array, first match wins.
//   [
//     { "method": "GET", "url": "http://localhost:8080/users/permissions", "body": [ ... ] },
//     { "url": "/\\/companies\\/\\d+$/", "body": { "id": 1, "name": "Acme" } },
//     { "url": "https://graph.microsoft.com/**", "status": 404 }
//   ]
// - method: optional, any method when omitted.
// - url: glob ("*" within a path segment, "**" across segments; query string ignored unless
//   it contains "?"), or a regex written as "/.../flags" (matched against the full URL).
// - status: default 200. body: JSON value, or a string sent as text. headers: optional.
// - bodyBase64 + contentType: binary responses (images, files).
//
// Usage from a playwright-core script:
//   const { installMocks } = require("./mock-routes.cjs");
//   const mocks = await installMocks(context, "/path/to/mocks.json");
//   ... mocks.unmatched lists requests to mocked origins that had no entry.
const fs = require("fs");

const toRegExp = (pattern) => {
  const re = pattern.match(/^\/(.+)\/([a-z]*)$/);
  if (re) return new RegExp(re[1], re[2]);
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\?/g, "\\?")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/?]*")
    .replace(/\u0000/g, ".*");
  // Without an explicit query in the pattern, ignore the query string of the request
  return new RegExp(`^${escaped}${pattern.includes("?") ? "" : "(\\?.*)?"}$`);
};

/**
 * @param {import('playwright-core').BrowserContext} context
 * @param {string} file path to the JSON mock file
 * @returns {{ hits: string[], unmatched: string[] }}
 */
async function installMocks(context, file) {
  const entries = JSON.parse(fs.readFileSync(file, "utf8")).map((e) => ({ ...e, re: toRegExp(e.url) }));
  // Requests to these origins are always answered: by a mock, or by a 404 that is reported
  const origins = new Set(
    entries
      .map((e) => (e.url.startsWith("/") ? null : (e.url.match(/^(https?:\/\/[^/]+)/) || [])[1]))
      .filter(Boolean),
  );
  const result = { hits: [], unmatched: [] };
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };

  await context.route(
    (url) => origins.has(url.origin) || entries.some((e) => e.re.test(url.href)),
    async (route) => {
      const req = route.request();
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      const entry = entries.find((e) => (!e.method || e.method.toUpperCase() === req.method()) && e.re.test(req.url()));
      const label = `${req.method()} ${req.url()}`;
      if (!entry) {
        result.unmatched.push(label);
        return route.fulfill({ status: 404, headers: cors, contentType: "application/json", body: JSON.stringify({ error: "no mock entry" }) });
      }
      result.hits.push(label);
      const headers = { ...cors, ...(entry.headers || {}) };
      if (entry.bodyBase64 !== undefined) {
        return route.fulfill({ status: entry.status || 200, headers, contentType: entry.contentType || "application/octet-stream", body: Buffer.from(entry.bodyBase64, "base64") });
      }
      const isText = typeof entry.body === "string";
      return route.fulfill({
        status: entry.status || 200,
        headers,
        contentType: entry.contentType || (isText ? "text/plain" : "application/json"),
        body: entry.body === undefined ? "" : isText ? entry.body : JSON.stringify(entry.body),
      });
    },
  );
  return result;
}

module.exports = { installMocks };
