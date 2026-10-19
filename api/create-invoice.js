"use strict";

const { verifyInitData } = require("../lib/telegram");

const PACKS = {
  pack_50:  { title: "50 Credits",  description: "50 generation credits",  credits: 50,  stars: 50 },
  pack_150: { title: "150 Credits", description: "150 generation credits", credits: 150, stars: 120 },
  pack_400: { title: "400 Credits", description: "400 generation credits", credits: 400, stars: 280 },
  sub_month:{ title: "Pro Monthly", description: "Monthly plan (800 credits)", credits: 800, stars: 250 }
};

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

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    sendJson(res, 500, { error: "Bot not configured" });
    return;
  }

  const user = verifyInitData(req.headers["x-telegram-init-data"], botToken);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot to pay with Stars." });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const packId = body.pack_id;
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
        title: pack.title,
        description: pack.description,
        payload: payload,
        currency: "XTR",
        prices: [{ label: pack.title, amount: pack.stars }]
      }),
      signal: AbortSignal.timeout(10000)
    });
    const data = await tgRes.json();
    if (!data.ok || !data.result) {
      sendJson(res, 502, { error: data.description || "Could not create invoice" });
      return;
    }
    sendJson(res, 200, {
      invoice_url: data.result,
      pack_id: packId,
      credits: pack.credits,
      stars: pack.stars,
      payload: payload
    });
  } catch (e) {
    sendJson(res, 502, { error: "Telegram API error" });
  }
};
