"use strict";

const crypto = require("crypto");

function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  params.delete("hash");

  const pairs = [];
  for (const [key, value] of params.entries()) pairs.push(key + "=" + value);
  pairs.sort();
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const check = crypto.createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  const left = Buffer.from(check, "hex");
  const right = Buffer.from(hash, "hex");
  if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) return null;

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 24 * 60 * 60) return null;

  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch (error) {
    return null;
  }
  if (!user || typeof user.id !== "number") return null;
  return { id: user.id };
}

module.exports = { verifyInitData };
