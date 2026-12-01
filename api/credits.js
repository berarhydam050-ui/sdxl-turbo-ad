"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }
  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }
  if (!(await allow("credits:" + user.id, 30, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  try {
    sendJson(res, 200, await credits.readWallet(user.id));
  } catch (error) {
    sendJson(res, 502, { error: "Could not read credits" });
  }
};
