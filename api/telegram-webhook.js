"use strict";

const crypto = require("crypto");
const { sendJson, guard } = require("../lib/http");
const { parsePayload, claimAndGrant } = require("../lib/payments");
const { parseBody } = require("../lib/validate");

function secretOk(req) {
  const expected = process.env.TELEGRAM_WEBHOOK_SECRET || "";
  const got = (req.headers && req.headers["x-telegram-bot-api-secret-token"]) || "";
  if (!expected || typeof got !== "string" || expected.length < 16 || got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

async function answerPreCheckout(botToken, queryId, ok, errorMessage) {
  const body = { pre_checkout_query_id: queryId, ok: ok };
  if (!ok) body.error_message = errorMessage || "Payment could not be verified";
  await fetch("https://api.telegram.org/bot" + botToken + "/answerPreCheckoutQuery", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!secretOk(req)) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }
  const update = parseBody(req);

  if (update.pre_checkout_query) {
    const query = update.pre_checkout_query;
    const fromId = query.from && query.from.id;
    const parsed = parsePayload(query.invoice_payload, fromId);
    const amountOk = parsed && Number(query.total_amount) === parsed.pack.stars && query.currency === "XTR";
    try {
      await answerPreCheckout(botToken, query.id, Boolean(amountOk));
    } catch (error) {}
    sendJson(res, 200, { ok: true });
    return;
  }

  const message = update.message;
  const payment = message && message.successful_payment;
  if (payment && message.from) {
    const parsed = parsePayload(payment.invoice_payload, message.from.id);
    const chargeId = typeof payment.telegram_payment_charge_id === "string" ? payment.telegram_payment_charge_id : "";
    if (parsed && payment.currency === "XTR" && Number(payment.total_amount) === parsed.pack.stars && chargeId && chargeId.length <= 128) {
      await claimAndGrant(message.from.id, parsed, chargeId);
    }
  }
  sendJson(res, 200, { ok: true });
};
