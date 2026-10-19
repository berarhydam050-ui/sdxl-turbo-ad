"use strict";

const { verifyInitData } = require("../lib/telegram");
const credits = require("../lib/credits");

const PACKS = {
  pack_50: 50,
  pack_150: 150,
  pack_400: 400,
  sub_month: 800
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

  if (!credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  const user = verifyInitData(req.headers["x-telegram-init-data"], process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open from Telegram bot" });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const packId = body.pack_id;
  const status = body.status;
  const amount = PACKS[packId];

  if (status !== "paid" || !amount) {
    sendJson(res, 200, { ok: true, skipped: true });
    return;
  }

  try {
    const response = await fetch(
      process.env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/grant_credits",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY
        },
        body: JSON.stringify({ p_id: user.id, p_amount: amount }),
        signal: AbortSignal.timeout(8000)
      }
    );
    const text = await response.text();
    if (!response.ok) {
      // Fallback: read + patch
      const wallet = await credits.readWallet(user.id);
      const newBal = (wallet.balance || 0) + amount;
      await fetch(
        process.env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/wallets?telegram_id=eq." + user.id,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY,
            Prefer: "return=representation"
          },
          body: JSON.stringify({ balance: newBal })
        }
      );
      sendJson(res, 200, { balance: newBal, credits_added: amount });
      return;
    }
    const balance = text ? JSON.parse(text) : null;
    sendJson(res, 200, { balance: Number(balance), credits_added: amount });
  } catch (e) {
    sendJson(res, 502, { error: "Could not grant credits" });
  }
};
