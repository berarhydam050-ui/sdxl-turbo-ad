"use strict";

const { userFromRequest } = require("../lib/telegram");
const ads = require("../lib/ads");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");

function ymidFrom(req) {
  if (req.query && req.query.ymid != null) return String(req.query.ymid).trim();
  try {
    const url = new URL(req.url || "/", "http://localhost");
    return String(url.searchParams.get("ymid") || "").trim();
  } catch (error) {
    return "";
  }
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }
  if (!(await allow("adstatus:" + user.id, 40, 60))) {
    sendJson(res, 429, { error: "Too many requests." });
    return;
  }
  const ymid = ymidFrom(req);
  if (!ads.YMID_RE.test(ymid)) {
    sendJson(res, 400, { error: "Bad id" });
    return;
  }
  try {
    const row = await ads.readReward(ymid);
    if (!row) {
      sendJson(res, 200, { status: "pending" });
      return;
    }
    if (row.used_at) {
      sendJson(res, 200, { status: "used" });
      return;
    }
    sendJson(res, 200, { status: row.status === "valued" ? "valued" : "non_valued" });
  } catch (error) {
    sendJson(res, 502, { error: "Could not check the ad" });
  }
};
