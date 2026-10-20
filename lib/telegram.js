"use strict";

const crypto = require("crypto");

function checkHash(pairs, hash, botToken) {
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return false;
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const check = crypto.createHmac("sha256", secret).update(pairs.join("\n")).digest("hex");
  const left = Buffer.from(check, "hex");
  const right = Buffer.from(hash, "hex");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function parsedStandard(initData) {
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push(key + "=" + value);
  }
  pairs.sort();
  return { hash, pairs, params };
}

function parsedPlusLiteral(initData) {
  const pairs = [];
  let hash = "";
  const bag = new Map();
  for (const seg of String(initData).split("&")) {
    if (!seg) continue;
    const i = seg.indexOf("=");
    const rawKey = i < 0 ? seg : seg.slice(0, i);
    const rawVal = i < 0 ? "" : seg.slice(i + 1);
    const key = decodeURIComponent(rawKey.replace(/\+/g, "%2B"));
    const value = decodeURIComponent(rawVal.replace(/\+/g, "%2B"));
    if (key === "hash") hash = value;
    else {
      bag.set(key, value);
      pairs.push(key + "=" + value);
    }
  }
  pairs.sort();
  return { hash, pairs, bag };
}

function userFromParams(get) {
  let raw = get("user");
  if (!raw) return null;
  let user;
  try {
    user = JSON.parse(raw);
  } catch (error) {
    try {
      user = JSON.parse(decodeURIComponent(raw));
    } catch (error2) {
      return null;
    }
  }
  const id = typeof user.id === "number" ? user.id : Number(user.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const authDate = Number(get("auth_date") || 0);
  const now = Date.now() / 1000;
  if (!authDate || authDate > now + 300 || now - authDate > 24 * 60 * 60) return null;
  return { id };
}

function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const standard = parsedStandard(initData);
  if (checkHash(standard.pairs, standard.hash, botToken)) {
    return userFromParams(function (key) { return standard.params.get(key); });
  }
  const alt = parsedPlusLiteral(initData);
  if (checkHash(alt.pairs, alt.hash, botToken)) {
    return userFromParams(function (key) { return alt.bag.get(key) || ""; });
  }
  return null;
}

function initDataFromRequest(req) {
  const headers = (req && req.headers) || {};
  const header = headers["x-telegram-init-data"] || headers["telegram-init-data"];
  if (typeof header === "string" && header.indexOf("hash=") !== -1) return header;

  const url = typeof req.url === "string" ? req.url : "";
  const q = url.indexOf("?");
  if (q !== -1) {
    try {
      const params = new URLSearchParams(url.slice(q + 1));
      const fromQuery = params.get("init_data");
      if (fromQuery && fromQuery.indexOf("hash=") !== -1) return fromQuery;
    } catch (error) {}
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (error) { body = null; }
  }
  if (body && typeof body.init_data === "string" && body.init_data.indexOf("hash=") !== -1) {
    return body.init_data;
  }
  return typeof header === "string" ? header : "";
}

function userFromRequest(req, botToken) {
  return verifyInitData(initDataFromRequest(req), botToken);
}

module.exports = { verifyInitData, initDataFromRequest, userFromRequest };
