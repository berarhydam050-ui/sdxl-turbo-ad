"use strict";

const { verifyInitData } = require("../lib/telegram");
const credits = require("../lib/credits");

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }
  const user = verifyInitData(req.headers["x-telegram-init-data"], process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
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
