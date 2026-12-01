"use strict";

function parseIds(raw) {
  return String(raw || "")
    .split(/[,\s]+/)
    .map(function (part) { return Number(part); })
    .filter(function (id) { return Number.isSafeInteger(id) && id > 0; });
}

function ownerIds() {
  const fromEnv = parseIds(process.env.OWNER_TELEGRAM_IDS || process.env.OWNER_TELEGRAM_ID || "");
  if (fromEnv.length) return new Set(fromEnv);
  return new Set([6187218793]);
}

function isOwner(telegramId) {
  return ownerIds().has(Number(telegramId));
}

module.exports = { ownerIds, isOwner };
