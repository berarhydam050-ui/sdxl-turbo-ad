"use strict";

const COST_PER_IMAGE = 5;

// Telegram IDs that get unlimited credits (never deducted)
const UNLIMITED_IDS = new Set([
  6187218793
]);

function isUnlimited(telegramId) {
  return UNLIMITED_IDS.has(Number(telegramId));
}

function configured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.TELEGRAM_BOT_TOKEN);
}

async function rpc(name, args) {
  const response = await fetch(process.env.SUPABASE_URL.replace(/\/$/, "") + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  if (!response.ok) {
    const error = new Error("credit store failed");
    error.status = response.status;
    error.detail = text;
    throw error;
  }
  return text ? JSON.parse(text) : null;
}

function snapshot(row) {
  const balance = Number(row.balance) || 0;
  return {
    balance,
    images_left: Math.floor(balance / COST_PER_IMAGE),
    cost: COST_PER_IMAGE
  };
}

function unlimitedSnapshot() {
  return {
    balance: 999999,
    images_left: 999999,
    cost: COST_PER_IMAGE,
    unlimited: true
  };
}

async function readWallet(telegramId) {
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot();
  }
  const row = await rpc("ensure_wallet", { p_id: telegramId });
  return snapshot(row);
}

async function spend(telegramId) {
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot();
  }
  try {
    const balance = await rpc("spend_credits", { p_id: telegramId, p_cost: COST_PER_IMAGE });
    return { balance: Number(balance), images_left: Math.floor(Number(balance) / COST_PER_IMAGE), cost: COST_PER_IMAGE };
  } catch (error) {
    if (String(error.detail || "").includes("insufficient")) {
      const denied = new Error("Not enough credits");
      denied.code = "insufficient";
      throw denied;
    }
    throw error;
  }
}

async function refund(telegramId) {
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot();
  }
  const balance = await rpc("refund_credits", { p_id: telegramId, p_cost: COST_PER_IMAGE });
  return { balance: Number(balance), images_left: Math.floor(Number(balance) / COST_PER_IMAGE), cost: COST_PER_IMAGE };
}

async function reward(telegramId) {
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot();
  }
  try {
    const balance = await rpc("grant_reward", { p_id: telegramId });
    return { balance: Number(balance), images_left: Math.floor(Number(balance) / COST_PER_IMAGE), cost: COST_PER_IMAGE };
  } catch (error) {
    if (String(error.detail || "").includes("reward rejected")) {
      const denied = new Error("Reward was not accepted");
      denied.code = "rejected";
      throw denied;
    }
    throw error;
  }
}

module.exports = { COST_PER_IMAGE, configured, readWallet, spend, refund, reward, isUnlimited };
