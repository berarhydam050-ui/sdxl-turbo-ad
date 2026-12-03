"use strict";

const { sendJson, guard } = require("../lib/http");
const ads = require("../lib/ads");

function readParams(req) {
  const out = {};
  try {
    const url = new URL(req.url || "/", "http://localhost");
    url.searchParams.forEach(function (value, key) { out[key] = value; });
  } catch (error) {}
  if (req.body && typeof req.body === "object") {
    Object.keys(req.body).forEach(function (key) {
      if (out[key] == null && req.body[key] != null) out[key] = String(req.body[key]);
    });
  }
  return out;
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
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
  const ymid = String(params.ymid || "").trim();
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
