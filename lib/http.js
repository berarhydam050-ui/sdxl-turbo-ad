"use strict";

const ALLOWED_EXACT = new Set([
  "https://sdxl-turbo-ad.vercel.app",
  "https://web.telegram.org",
  "https://webk.telegram.org",
  "https://webz.telegram.org"
]);

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== "string") return false;
  if (ALLOWED_EXACT.has(origin)) return true;
  let url;
  try {
    url = new URL(origin);
  } catch (error) {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname;
  if (host === "telegram.org" || host.endsWith(".telegram.org")) return true;
  if (host === "t.me" || host.endsWith(".t.me")) return true;
  return /^sdxl-turbo-[a-z0-9-]+\.vercel\.app$/.test(host);
}

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
}

function sendJson(res, status, payload) {
  applySecurityHeaders(res);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

function guard(req, res) {
  applySecurityHeaders(res);
  const origin = req.headers && req.headers.origin;
  if (origin) {
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: "Origin not allowed" });
      return true;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Telegram-Init-Data, X-Job-Token");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return true;
  }
  return false;
}

module.exports = { isAllowedOrigin, applySecurityHeaders, sendJson, guard };
