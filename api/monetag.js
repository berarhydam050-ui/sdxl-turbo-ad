"use strict";

const { sendJson, applySecurityHeaders } = require("../lib/http");
const ads = require("../lib/ads");

function addParam(out, key, value) {
  if (value == null || out[key] != null) return;
  out[key] = Array.isArray(value) ? String(value[0]) : String(value);
}

function readParams(req) {
  const out = {};
  if (req.query && typeof req.query === "object") {
    Object.keys(req.query).forEach(function (key) { addParam(out, key, req.query[key]); });
  }
  try {
    const raw = req.url || "/";
    const url = new URL(raw, "http://localhost");
    url.searchParams.forEach(function (value, key) { addParam(out, key, value); });
  } catch (error) {}
  if (req.body && typeof req.body === "object") {
    Object.keys(req.body).forEach(function (key) { addParam(out, key, req.body[key]); });
  }
  return out;
}

module.exports = async function handler(req, res) {
  // Server-to-server postback. Do not origin-check it: Monetag has no browser Origin,
  // and a stray Origin would otherwise be rejected before the reward is saved.
  applySecurityHeaders(res);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  const secret = process.env.MONETAG_POSTBACK_SECRET || "";
  if (!secret) {
    sendJson(res, 503, { error: "Postback secret is not configured" });
    return;
  }
  const params = readParams(req);
  if (params.secret !== secret && params.key !== secret) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  const event = String(params.reward_event_type || "").toLowerCase();
  const ymid = String(params.ymid || params.variable2 || "").trim();
  if ((event !== "valued" && event !== "non_valued") || !ads.YMID_RE.test(ymid)) {
    sendJson(res, 200, { ok: true, granted: false });
    return;
  }
  try {
    const saved = await ads.recordEvent(ymid, event);
    sendJson(res, saved ? 200 : 502, saved ? { ok: true, granted: event === "valued" } : { error: "Could not record reward" });
  } catch (error) {
    sendJson(res, 502, { error: "Could not record reward" });
  }
};
