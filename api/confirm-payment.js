"use strict";

const { userFromRequest } = require("../lib/telegram");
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

async function supabase(path, options = {}) {
  const base = process.env.SUPABASE_URL.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const res = await fetch(base + path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: "Bearer " + key,
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(8000)
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {}
  return { ok: res.ok, status: res.status, data, text };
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

  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open from Telegram bot" });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }
  body = body || {};

  const packId = body.pack_id;
  const status = body.status;
  const payload = typeof body.payload === "string" ? body.payload.trim() : "";
  const amount = PACKS[packId];

  if (status !== "paid" || !amount) {
    sendJson(res, 200, { ok: true, skipped: true });
    return;
  }

  // Payload must be the one created for this user + pack: stillframe:packId:telegramId:timestamp
  const expectedPrefix = "stillframe:" + packId + ":" + user.id + ":";
  if (!payload || payload.indexOf(expectedPrefix) !== 0) {
    sendJson(res, 400, { error: "Invalid payment payload" });
    return;
  }

  const ts = Number(payload.slice(expectedPrefix.length));
  if (!Number.isFinite(ts) || Date.now() - ts > 2 * 60 * 60 * 1000 || ts > Date.now() + 60000) {
    sendJson(res, 400, { error: "Payment link expired" });
    return;
  }

  // One-time claim: reject if payload already used
  const claim = await supabase("/rest/v1/payment_claims", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      telegram_id: user.id,
      pack_id: packId,
      payload: payload,
      credits_added: amount
    })
  });

  if (!claim.ok) {
    // Unique violation = already claimed
    if (claim.status === 409 || String(claim.text || "").toLowerCase().indexOf("duplicate") !== -1) {
      sendJson(res, 409, { error: "This payment was already claimed" });
      return;
    }
    sendJson(res, 502, { error: "Could not record payment" });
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
      sendJson(res, 502, { error: "Could not grant credits" });
      return;
    }
    const balance = text ? JSON.parse(text) : null;
    sendJson(res, 200, { balance: Number(balance), credits_added: amount });
  } catch (e) {
    sendJson(res, 502, { error: "Could not grant credits" });
  }
};
