"use strict";

const { verifyInitData } = require("../lib/telegram");
const credits = require("../lib/credits");

const STYLES = new Set(["none", "photo", "anime", "cyberpunk", "3d", "fantasy", "cinematic"]);
const RATIOS = new Set(["1:1", "9:16", "16:9"]);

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

  const endpoint = process.env.MODAL_ENDPOINT_URL;
  const proxyKey = process.env.MODAL_TOKEN_ID;
  const proxySecret = process.env.MODAL_TOKEN_SECRET;
  if (!endpoint || !proxyKey || !proxySecret || !credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  const user = verifyInitData(req.headers["x-telegram-init-data"], process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const style = STYLES.has(body.style) ? body.style : "";
  const ratio = RATIOS.has(body.ratio) ? body.ratio : "";
  if (!prompt || prompt.length > 300) {
    sendJson(res, 400, { error: "Prompt must be 1 to 300 characters" });
    return;
  }
  if (!style || !ratio) {
    sendJson(res, 400, { error: "Choose a style and a size" });
    return;
  }

  let wallet;
  try {
    wallet = await credits.spend(user.id);
  } catch (error) {
    if (error.code === "insufficient") {
      sendJson(res, 402, { error: "Not enough credits. Watch an ad to earn more." });
      return;
    }
    sendJson(res, 502, { error: "Could not check credits" });
    return;
  }

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Modal-Key": proxyKey,
        "Modal-Secret": proxySecret
      },
      body: JSON.stringify({ prompt, style, ratio }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    const restored = await credits.refund(user.id).catch(() => wallet);
    sendJson(res, 502, { error: "Could not join the line", ...restored });
    return;
  }

  const payload = await upstream.json().catch(() => ({ error: "Generation failed" }));
  if (!upstream.ok) {
    const restored = await credits.refund(user.id).catch(() => wallet);
    sendJson(res, upstream.status, { error: payload.error || payload.detail || "Generation failed", ...restored });
    return;
  }
  sendJson(res, 200, { ...payload, ...wallet });
};
