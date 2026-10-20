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

  if (!endpoint || !proxyKey || !proxySecret) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  // Try to get Telegram user, but do NOT block if missing (for old UI compatibility)
  let user = null;
  try {
    user = verifyInitData(req.headers["x-telegram-init-data"], process.env.TELEGRAM_BOT_TOKEN);
  } catch (e) {}

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const style = STYLES.has(body.style) ? body.style : "none";
  const ratio = RATIOS.has(body.ratio) ? body.ratio : "1:1";

  if (!prompt || prompt.length > 300) {
    sendJson(res, 400, { error: "Prompt must be 1 to 300 characters" });
    return;
  }

  // Only spend credits if we have a verified Telegram user
  let wallet = null;
  if (user && credits.configured()) {
    try {
      wallet = await credits.spend(user.id);
    } catch (error) {
      if (error.code === "insufficient") {
        sendJson(res, 402, { error: "Not enough credits. Watch an ad to earn more." });
        return;
      }
      // If credit system fails, continue without charging (for testing)
    }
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
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    if (user && wallet) {
      await credits.refund(user.id).catch(() => {});
    }
    sendJson(res, 502, { error: "Could not join the line" });
    return;
  }

  const payload = await upstream.json().catch(() => ({ error: "Generation failed" }));

  if (!upstream.ok) {
    if (user && wallet) {
      await credits.refund(user.id).catch(() => {});
    }
    sendJson(res, upstream.status || 502, { error: payload.error || payload.detail || "Generation failed" });
    return;
  }

  // Return in a format that works for both old and new frontends
  const response = {
    ...payload,
    ...(wallet || {})
  };

  // If the backend returns an image URL, also provide it as job-style for old UI compatibility
  if (payload.url || payload.image) {
    response.job_id = payload.job_id || "direct";
  }

  sendJson(res, 200, response);
};
