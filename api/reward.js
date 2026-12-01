"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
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
  if (!(await allow("reward:" + user.id, 8, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  try {
    sendJson(res, 200, await credits.reward(user.id));
  } catch (error) {
    if (error.code === "rejected") {
      sendJson(res, 429, { error: "Wait 20 seconds between ads. The daily ad limit is 20." });
      return;
    }
    sendJson(res, 502, { error: "Could not add the credit" });
  }
};
