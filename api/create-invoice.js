"use strict";

const { userFromRequest } = require("../lib/telegram");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");
const { PACKS } = require("../lib/payments");
const { parseBody } = require("../lib/validate");

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    sendJson(res, 500, { error: "Bot not configured" });
    return;
  }
  const user = userFromRequest(req, botToken);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot to pay with Stars." });
    return;
  }
  if (!(await allow("invoice:" + user.id, 8, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  const body = parseBody(req);
  const packId = body.pack_id || body.pack;
  const pack = PACKS[packId];
  if (!pack) {
    sendJson(res, 400, { error: "Unknown pack" });
    return;
  }
  const payload = "stillframe:" + packId + ":" + user.id + ":" + Date.now();
  try {
    const tgRes = await fetch("https://api.telegram.org/bot" + botToken + "/createInvoiceLink", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: packId === "sub_month" ? "Pro Monthly" : pack.credits + " Credits",
        description: pack.credits + " generation credits",
        payload: payload,
        currency: "XTR",
        prices: [{ label: pack.credits + " credits", amount: pack.stars }]
      }),
      signal: AbortSignal.timeout(10000)
    });
    const data = await tgRes.json();
    let invoiceUrl = "";
    try {
      const parsed = new URL(data.result);
      if (parsed.protocol === "https:" && parsed.hostname === "t.me") invoiceUrl = parsed.toString();
    } catch (error) {}
    if (!data.ok || !invoiceUrl) {
      sendJson(res, 502, { error: "Could not create invoice" });
      return;
    }
    sendJson(res, 200, {
      invoice_url: invoiceUrl,
      pack_id: packId,
      credits: pack.credits,
      stars: pack.stars,
      payload: payload
    });
  } catch (error) {
    sendJson(res, 502, { error: "Could not create invoice" });
  }
};
