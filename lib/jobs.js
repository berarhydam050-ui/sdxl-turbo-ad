"use strict";

const crypto = require("crypto");

function signingSecret() {
  return process.env.JOB_SIGNING_SECRET || process.env.TELEGRAM_BOT_TOKEN || "";
}

function jobToken(jobId, telegramId) {
  const secret = signingSecret();
  if (!secret) return "";
  return crypto.createHmac("sha256", secret).update(String(telegramId) + ":" + jobId).digest("hex");
}

function verifyJobToken(jobId, telegramId, token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/i.test(token)) return false;
  const expected = jobToken(jobId, telegramId);
  if (!expected) return false;
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(token, "hex");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

module.exports = { jobToken, verifyJobToken };
