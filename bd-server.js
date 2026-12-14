#!/usr/bin/env node
/**
 * bd-server — Bright Data Web Unlocker drop-in for the fleet `web` scraper.
 *
 * Exposes the minimal molx-compatible HTTP surface that midgard's `web`
 * backend needs:
 *   GET  /openapi.json   (the api-to-mcp REST wrapper's OpenAPI doc)
 *   POST /fetch          -> Web Unlocker (one URL -> rendered markdown/html)
 *   GET  /health
 *
 * Per the fleet decision the MCP-facing `web` surface is ONLY `post_fetch`.
 * The @sgaluza/api-to-mcp wrapper maps POST /fetch -> MCP tool `post_fetch`,
 * so the downstream tool surface (post_fetch) stays unchanged from molx.
 *
 * bd-server ALSO serves a Firecrawl-v2-compatible `POST /v2/scrape` route for
 * Open WebUI's native web loader (OWUI web.loader.engine=firecrawl hits
 * {firecrawl_api_url}/v2/scrape). This keeps OWUI/Sparx native fetch_url on
 * Bright Data without resurrecting the retired molx scraper. Request/response
 * follow Firecrawl v2: POST {"url","formats":["markdown"],"timeout":<ms>}
 * -> 200 {"data":{"markdown":"...","metadata":{...}}}.
 *
 * Backed by Bright Data Web Unlocker (zone mcp_unlocker) with round-robin
 * key rotation across BRIGHTDATA_KEYS_1..N. On a per-account failure
 * (rate limit / quota exhausted / account error — Bright Data reports
 * `x-brd-err-code` 4xx with e.g. client_10100) the request transparently
 * retries with the NEXT key; only when every key fails does the request error.
 * Keys live ONLY in memory — never logged, never returned in a response.
 *
 * REDDIT GUARD (fleet doctrine): reddit.com (any subdomain) is NEVER routed
 * to Bright Data — reddit is KYC-blocked on BD and the fleet never fetches
 * reddit by datacenter IP. Such URLs get a structured error pointing the
 * caller at the `reddit` backend.
 *
 * No external npm deps. Node >= 18 (global fetch not required; uses http/https).
 */
"use strict";

const http = require("http");
const https = require("https");

const PORT = process.env.PORT || 8080;

// ── key rotation pool ────────────────────────────────────────────────────────
// Keys come from env BRIGHTDATA_KEYS_1..N (each = one Bright Data account/token).
// Kept ONLY in memory; never logged, never returned.
function loadKeys() {
  const keys = [];
  for (let i = 1; i < 64; i++) {
    const k = process.env[`BRIGHTDATA_KEYS_${i}`];
    if (k && k.trim()) keys.push(k.trim());
  }
  return keys;
}
let KEY_POOL = loadKeys();
let rr = 0; // round-robin index

function nextKey() {
  if (KEY_POOL.length === 0) return null;
  const k = KEY_POOL[rr % KEY_POOL.length];
  rr = (rr + 1) % KEY_POOL.length;
  return k;
}

// ── Bright Data Web Unlocker ─────────────────────────────────────────────────
const BD_HOST = "api.brightdata.com";
const BD_PATH = "/request";
// Bright Data's unlocker can take well over a minute on a heavy page. The fleet-web MCP waits 110 s and the
// gateway 120 s, so the upstream request gets up to 100 s by default. A caller's own `timeout` is honoured inside
// [5 s, 105 s]: Firecrawl callers (Open WebUI) send milliseconds, while a model calling the MCP tool tends to mean
// seconds, so a value under 1000 is read as seconds.
const DEFAULT_TIMEOUT_MS = Number(process.env.BD_TIMEOUT_MS) || 100000;
function requestTimeout(opts) {
  let t = Number(opts && opts.timeout);
  if (t > 0 && t < 1000) t *= 1000;
  return t > 0 ? Math.min(Math.max(t, 5000), 105000) : DEFAULT_TIMEOUT_MS;
}

/**
 * True for a per-account Bright Data failure (rate / quota / exhaustion /
 * account-level error). Bright Data surfaces these as a 4xx/5xx with an
 * `x-brd-err-code` header; quota-exhausted is `client_10100`. When true the
 * request may succeed with a DIFFERENT account, so we rotate to the next key
 * instead of failing immediately.
 */
function isAccountFailure(status, errCode, body) {
  if (errCode) {
    // x-brd-err-code values are per-account/provider errors.
    // client_10100 = "You have reached the maximum number of requests"
    // (the common quota-exhausted code). Any 4xx/5xx x-brd-err-code is
    // account-level — a fresh key may still have quota.
    return true;
  }
  if (status >= 400 && status <= 499) {
    // 4xx without an x-brd-err-code is likely account/billing-level too;
    // rotating is cheap and harmless.
    return true;
  }
  return false;
}

/**
 * Fetch one URL through the Web Unlocker. Returns { status, ct, body }.
 * Rotates through every key in the pool on per-account failures; only when
 * ALL keys fail does it reject.
 */
function bdFetch(url, opts) {
  return new Promise((resolve, reject) => {
    if (KEY_POOL.length === 0) {
      return reject(new Error("No BRIGHTDATA_KEYS_* configured"));
    }
    const total = KEY_POOL.length;
    let attempt = 0;
    let lastError = null;

    const tryNext = () => {
      if (attempt >= total) {
        return reject(
          lastError ||
            new Error("All Bright Data keys exhausted (every key failed)")
        );
      }
      attempt++;
      const key = nextKey();
      const qs = new URLSearchParams({ url });
      const body = JSON.stringify({
        zone: process.env.BRIGHTDATA_ZONE || "mcp_unlocker",
        url,
        format: "raw",
        data_format: "html",
      });
      const req = https.request(
        {
          host: BD_HOST,
          path: `${BD_PATH}?${qs.toString()}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${key}`,
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: requestTimeout(opts),
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const ct = res.headers["content-type"] || "";
            const status = res.statusCode || 0;
            const errCode = res.headers["x-brd-err-code"];
            if (status >= 400 || errCode) {
              const msg = `BD ${status}${
                errCode ? " err=" + errCode : ""
              }: ${raw.slice(0, 200)}`;
              if (isAccountFailure(status, errCode, raw)) {
                lastError = new Error(msg);
                return tryNext(); // rotate to a fresh key
              }
              // Non-account failure (e.g. bad URL, zone misconfig): fail now.
              return reject(new Error(msg));
            }
            resolve({ status, ct, body: raw });
          });
        }
      );
      let timedOut = false;
      req.on("timeout", () => {
        timedOut = true;
        req.destroy(new Error(`BD request timed out after ${requestTimeout(opts) / 1000} s`));
      });
      req.on("error", (e) => {
        // A slow page is not a key problem: trying the next key would only wait the whole timeout again.
        if (timedOut) return reject(e);
        lastError = e;
        tryNext();
      });
      req.end(body);
    };

    tryNext();
  });
}

// ── HTML→markdown (tiny, no deps; adequate for our consumers) ─────────────────
function htmlToMarkdown(html) {
  if (!html) return "";
  let s = html;
  // strip script/style
  s = s.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // preserve code blocks: turn <pre>/<code> into fenced blocks
  s = s.replace(/<(pre|code)[^>]*>/gi, "\n```\n");
  s = s.replace(/<\/(pre|code)>/gi, "\n```\n");
  // preserve headings: h1-h6 -> markdown #..######
  s = s.replace(/<h([1-6])[^>]*>/gi, (m, lvl) => "\n" + "#".repeat(Number(lvl)) + " ");
  s = s.replace(/<\/(h[1-6])>/gi, "\n");
  // preserve links: <a href="...">text</a> -> [text](href) (cheap, only simple cases)
  s = s.replace(/<a[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, text) => {
    const t = text.replace(/<[^>]+>/g, "").trim();
    return t ? `[${t}](${href})` : href;
  });
  // preserve bold/italic lightly
  s = s.replace(/<(strong|b)[^>]*>/gi, "**").replace(/<\/(strong|b)>/gi, "**");
  s = s.replace(/<(em|i)[^>]*>/gi, "*").replace(/<\/(em|i)>/gi, "*");
  // list bullets
  s = s.replace(/<li[^>]*>/gi, "\n- ");
  s = s.replace(/<\/li>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<p[^>]*>/gi, "\n\n").replace(/<\/p>/gi, "\n");
  s = s.replace(/<div[^>]*>/gi, "\n").replace(/<\/div>/gi, "\n");
  // strip all remaining tags
  s = s.replace(/<[^>]+>/g, " ");
  // decode a few entities
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
  // collapse whitespace
  s = s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return s;
}

// ── tiny request helper ───────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

// ── reddit guard ─────────────────────────────────────────────────────────────
function isRedditUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    return host === "reddit.com" || host.endsWith(".reddit.com");
  } catch (e) {
    return false;
  }
}

// ── OpenAPI (minimal: /fetch + /health only — the fleet `web` surface) ──────
const openapi = {
  openapi: "3.1.0",
  info: { title: "brightdata-mcp (fleet web drop-in)", version: "2.0.0" },
  paths: {
    "/fetch": {
      post: {
        summary: "Fetch a single URL",
        description:
          "Runs a Web Unlocker fetch for one URL and returns rendered content. " +
          "`dump` selects the output format (markdown default, html, text). " +
          "reddit.com URLs are rejected by fleet doctrine — use the `reddit` backend.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  dump: {
                    type: "string",
                    enum: ["markdown", "html", "text"],
                  },
                  wait: { type: "integer" },
                  timeout: { type: "integer" },
                  selector: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Fetch result",
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
    "/v2/scrape": {
      post: {
        summary: "Scrape a single URL (Firecrawl v2 shape)",
        description:
          "Firecrawl-v2-compatible scrape for Open WebUI's native web loader. " +
          "POST {\"url\",\"formats\":[\"markdown\"]} -> {\"data\":{\"markdown\":...}}.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["url"],
                properties: {
                  url: { type: "string", format: "uri" },
                  formats: { type: "array", items: { type: "string" } },
                  timeout: { type: "integer" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Scrape result (Firecrawl v2 shape)",
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
    },
    "/health": {
      get: { summary: "Health", responses: { 200: { description: "OK" } } },
    },
  },
};

// ── handlers ──────────────────────────────────────────────────────────────────
async function handleFetch(req, res, body) {
  const url = body && body.url;
  if (!url) return json(res, 400, { ok: false, error: "missing url" });
  if (isRedditUrl(url)) {
    return json(res, 400, {
      ok: false,
      error:
        "reddit.com must go through the reddit backend (reddit_mcp), not web/Bright Data — fleet doctrine",
    });
  }
  try {
    const { body: html, status, ct } = await bdFetch(url, body);
    const dump = body.dump || "markdown";
    let result;
    if (dump === "html") result = html;
    else result = htmlToMarkdown(html); // markdown (default) and text both get markdown-ish output
    json(res, 200, { ok: true, url, result, statusCode: status, contentType: ct });
  } catch (e) {
    json(res, 502, { ok: false, error: String(e.message) });
  }
}

// ── Firecrawl-v2 /v2/scrape (Open WebUI native web loader) ───────────────────
// OWUI's retrieval/web/firecrawl.py POSTs {base}/v2/scrape with
//   {"url", "formats":["markdown"], "timeout":<ms>, ...}
// and reads response.data.markdown + response.data.metadata. We satisfy that
// contract over the same Bright Data Web Unlocker fetch used by /fetch.
async function handleV2Scrape(req, res, body) {
  const url = body && body.url;
  if (!url) return json(res, 400, { error: "URL is required" });
  if (isRedditUrl(url)) {
    return json(res, 400, {
      error:
        "reddit.com must go through the reddit backend (reddit_mcp), not web/Bright Data — fleet doctrine",
    });
  }
  try {
    const { body: html, status, ct } = await bdFetch(url, body);
    const markdown = htmlToMarkdown(html);
    const metadata = {};
    // Lightweight <title> extraction for OWUI document metadata.
    const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) metadata.title = tm[1].replace(/<[^>]+>/g, " ").trim().slice(0, 300);
    // Best-effort meta description.
    const dm = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i);
    if (dm) metadata.description = dm[1].slice(0, 500);
    metadata.url = url;
    metadata.statusCode = status;
    return json(res, 200, {
      success: true,
      data: { markdown, metadata },
    });
  } catch (e) {
    // Firecrawl returns 5xx on failure; OWUI retries 500/502/503/504.
    return json(res, 502, { success: false, error: String(e.message) });
  }
}

// ── server ────────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost`);
  const p = u.pathname;

  if (req.method === "GET" && p === "/openapi.json") {
    return json(res, 200, openapi);
  }
  if (req.method === "GET" && p === "/health") {
    return json(res, 200, { status: "ok", keys: KEY_POOL.length });
  }
  if (req.method === "POST" && p === "/fetch") {
    try {
      const body = await readBody(req);
      return await handleFetch(req, res, body);
    } catch (e) {
      return json(res, 400, { ok: false, error: String(e.message) });
    }
  }
  if (req.method === "POST" && p === "/v2/scrape") {
    try {
      const body = await readBody(req);
      return await handleV2Scrape(req, res, body);
    } catch (e) {
      return json(res, 400, { ok: false, error: String(e.message) });
    }
  }
  return json(res, 404, { ok: false, error: "not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`bd-server listening on :${PORT} (${KEY_POOL.length} keys)`);
});
