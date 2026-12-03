"use strict";

const { sendJson, applySecurityHeaders } = require("../lib/http");
const ads = require("../lib/ads");

function readParams(req) {
  const out = {};
  function add(key, value) {
    if (out[key]) return;
    if (value == null) return;
    const str = Array.isArray(value) ? String(value[0]) : String(value);
    if (!str) return;
    out[key] = str;
  }
  try {
    const url = new URL(req.url || "/", "http://localhost");
    url.searchParams.forEach(function (value, key) { add(String(key).toLowerCase(), value); });
  } catch (error) {}
  if (req.query && typeof req.query === "object") {
    Object.keys(req.query).forEach(function (key) { add(String(key).toLowerCase(), req.query[key]); });
  }
  if (req.body && typeof req.body === "object") {
    Object.keys(req.body).forEach(function (key) { add(String(key).toLowerCase(), req.body[key]); });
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
