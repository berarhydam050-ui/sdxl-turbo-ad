"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");
const { parsePayload, findCharge, claimAndGrant } = require("../lib/payments");
const { parseBody } = require("../lib/validate");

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
    sendJson(res, 401, { error: "Open from Telegram bot" });
    return;
  }
  if (!(await allow("pay:" + user.id, 10, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  const body = parseBody(req);
  if (body.status !== "paid") {
    sendJson(res, 400, { error: "Payment was not completed" });
    return;
  }
  const parsed = parsePayload(body.payload, user.id);
  if (!parsed) {
    sendJson(res, 400, { error: "Invalid payment payload" });
    return;
  }
  let chargeId;
  try {
    chargeId = await findCharge(process.env.TELEGRAM_BOT_TOKEN, parsed.payload, parsed.pack.stars, user.id);
  } catch (error) {
    sendJson(res, 502, { error: "Could not verify payment" });
    return;
  }
  if (!chargeId) {
    sendJson(res, 402, { error: "Telegram has not confirmed this payment" });
    return;
  }
  const result = await claimAndGrant(user.id, parsed, chargeId);
  if (result.ok) {
    sendJson(res, 200, { balance: result.balance, credits_added: result.credits });
    return;
  }
  if (result.code === "duplicate") {
    try {
      const wallet = await credits.readWallet(user.id);
      sendJson(res, 200, { balance: wallet.balance, already: true });
    } catch (error) {
      sendJson(res, 200, { already: true });
    }
    return;
  }
  sendJson(res, 502, { error: "Could not grant credits" });
};
