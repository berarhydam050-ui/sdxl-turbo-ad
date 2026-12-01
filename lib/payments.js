"use strict";

const PACKS = {
  pack_50: { credits: 50, stars: 50 },
  pack_150: { credits: 150, stars: 120 },
  pack_400: { credits: 400, stars: 280 },
  sub_month: { credits: 800, stars: 250 }
};

function parsePayload(payload, telegramId) {
  if (typeof payload !== "string") return null;
  const match = /^stillframe:(pack_50|pack_150|pack_400|sub_month):(\d+):(\d{10,16})$/.exec(payload.trim());
  if (!match) return null;
  if (Number(match[2]) !== Number(telegramId)) return null;
  const ts = Number(match[3]);
  const now = Date.now();
  if (!Number.isFinite(ts) || ts > now + 60000 || now - ts > 2 * 60 * 60 * 1000) return null;
  const packId = match[1];
  return { packId: packId, payload: payload.trim(), pack: PACKS[packId] };
}

async function supabase(path, options) {
  const base = process.env.SUPABASE_URL.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const response = await fetch(base + path, {
    method: options && options.method,
    headers: Object.assign({
      "Content-Type": "application/json",
      apikey: key,
      Authorization: "Bearer " + key
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  return { ok: response.ok, status: response.status, text: text };
}

async function findCharge(botToken, payload, stars, telegramId) {
  const refunded = new Set();
  const matches = [];
  for (let offset = 0; offset <= 200; offset += 100) {
    const response = await fetch("https://api.telegram.org/bot" + botToken + "/getStarTransactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ offset: offset, limit: 100 }),
      signal: AbortSignal.timeout(10000)
    });
    const data = await response.json();
    if (!data.ok || !data.result || !Array.isArray(data.result.transactions)) return null;
    const txs = data.result.transactions;
    for (const tx of txs) {
      if (tx && tx.receiver && !tx.source && tx.id) refunded.add(String(tx.id));
    }
    for (const tx of txs) {
      const source = tx && tx.source;
      if (!source || source.type !== "user" || source.transaction_type !== "invoice_payment") continue;
      if (source.invoice_payload !== payload) continue;
      if (Number(tx.amount) !== Number(stars)) continue;
      if (!source.user || Number(source.user.id) !== Number(telegramId)) continue;
      matches.push(String(tx.id));
    }
    if (txs.length < 100) break;
  }
  return matches.find(function (id) { return !refunded.has(id); }) || null;
}

async function claimAndGrant(telegramId, parsed, chargeId) {
  const claim = await supabase("/rest/v1/payment_claims", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      telegram_id: telegramId,
      pack_id: parsed.packId,
      payload: parsed.payload,
      charge_id: chargeId,
      credits_added: parsed.pack.credits
    })
  });
  if (!claim.ok) {
    const duplicate = claim.status === 409 || /duplicate|unique/i.test(claim.text || "");
    return duplicate ? { ok: false, code: "duplicate" } : { ok: false, code: "store" };
  }
  try {
    const granted = await supabase("/rest/v1/rpc/grant_credits", {
      method: "POST",
      body: JSON.stringify({ p_id: telegramId, p_amount: parsed.pack.credits })
    });
    if (!granted.ok) {
      await supabase("/rest/v1/payment_claims?payload=eq." + encodeURIComponent(parsed.payload), { method: "DELETE" });
      return { ok: false, code: "grant" };
    }
    let balance = null;
    try {
      balance = granted.text ? JSON.parse(granted.text) : null;
    } catch (error) {
      balance = null;
    }
    return { ok: true, balance: Number(balance), credits: parsed.pack.credits };
  } catch (error) {
    await supabase("/rest/v1/payment_claims?payload=eq." + encodeURIComponent(parsed.payload), { method: "DELETE" });
    return { ok: false, code: "grant" };
  }
}

module.exports = { PACKS, parsePayload, findCharge, claimAndGrant };
