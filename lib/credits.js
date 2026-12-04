"use strict";

const { isOwner } = require("./owners");

const COST_FAST = 2;
const COST_HQ = 4;
const COST_PER_IMAGE = COST_HQ; // default / legacy

function isUnlimited(telegramId) {
  return isOwner(telegramId);
}

function configured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY && process.env.TELEGRAM_BOT_TOKEN);
}

function headers() {
  return {
    "Content-Type": "application/json",
    apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY
  };
}

async function rpc(name, args) {
  const response = await fetch(process.env.SUPABASE_URL + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: headers(),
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

function snapshot(row, cost) {
  const balance = Number(row.balance) || 0;
  const unit = cost || COST_PER_IMAGE;
  return {
    balance,
    images_left: Math.floor(balance / unit),
    cost: unit
  };
}

function unlimitedSnapshot(cost) {
  const unit = cost || COST_PER_IMAGE;
  return {
    balance: 999999,
    images_left: 999999,
    cost: unit,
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

async function spend(telegramId, cost) {
  const unit = Math.max(1, Number(cost) || COST_PER_IMAGE);
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot(unit);
  }
  try {
    const balance = await rpc("spend_credits", { p_id: telegramId, p_cost: unit });
    return {
      balance: Number(balance),
      images_left: Math.floor(Number(balance) / unit),
      cost: unit
    };
  } catch (error) {
    if (String(error.detail || "").includes("insufficient")) {
      const denied = new Error("Not enough credits");
      denied.code = "insufficient";
      throw denied;
    }
    throw error;
  }
}

async function refund(telegramId, cost) {
  const unit = Math.max(1, Number(cost) || COST_PER_IMAGE);
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot(unit);
  }
  const balance = await rpc("refund_credits", { p_id: telegramId, p_cost: unit });
  return {
    balance: Number(balance),
    images_left: Math.floor(Number(balance) / unit),
    cost: unit
  };
}

async function reward(telegramId) {
  if (isUnlimited(telegramId)) {
    return unlimitedSnapshot();
  }
  try {
    const balance = await rpc("grant_reward", { p_id: telegramId });
    return {
      balance: Number(balance),
      images_left: Math.floor(Number(balance) / COST_PER_IMAGE),
      cost: COST_PER_IMAGE
    };
  } catch (error) {
    if (String(error.detail || "").includes("reward rejected")) {
      const denied = new Error("Reward was not accepted");
      denied.code = "rejected";
      throw denied;
    }
    throw error;
  }
}

module.exports = {
  COST_PER_IMAGE,
  COST_FAST,
  COST_HQ,
  configured,
  readWallet,
  spend,
  refund,
  reward,
  isUnlimited
};
