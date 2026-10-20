"use strict";

const { verifyInitData } = require("../lib/telegram");

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

async function supabaseFetch(path, options = {}) {
  const url = process.env.SUPABASE_URL.replace(/\/$/, "") + path;
  const res = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY,
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(8000)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) {}
  return { ok: res.ok, status: res.status, data, text };
}

module.exports = async function handler(req, res) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    sendJson(res, 500, { error: "Server not configured" });
    return;
  }

  const user = verifyInitData(req.headers["x-telegram-init-data"], botToken);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }

  const telegramId = user.id;

  // GET = list gallery
  if (req.method === "GET") {
    const result = await supabaseFetch(
      "/rest/v1/telegram_images?telegram_id=eq." + telegramId + "&order=created_at.desc&select=id,prompt,url,created_at"
    );
    if (!result.ok) {
      sendJson(res, 502, { error: "Could not load gallery" });
      return;
    }
    sendJson(res, 200, { images: result.data || [] });
    return;
  }

  // POST = save image (when user downloads)
  if (req.method === "POST") {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 300) : "";

    if (!url) {
      sendJson(res, 400, { error: "Missing image url" });
      return;
    }

    const result = await supabaseFetch("/rest/v1/telegram_images", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        telegram_id: telegramId,
        prompt: prompt || "Untitled",
        url: url
      })
    });

    if (!result.ok) {
      sendJson(res, 502, { error: "Could not save image" });
      return;
    }

    const saved = Array.isArray(result.data) ? result.data[0] : result.data;
    sendJson(res, 200, { ok: true, image: saved });
    return;
  }

  // DELETE = remove image
  if (req.method === "DELETE") {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const id = body.id;
    if (!id) {
      sendJson(res, 400, { error: "Missing image id" });
      return;
    }

    const result = await supabaseFetch(
      "/rest/v1/telegram_images?id=eq." + encodeURIComponent(id) + "&telegram_id=eq." + telegramId,
      { method: "DELETE" }
    );

    if (!result.ok) {
      sendJson(res, 502, { error: "Could not delete image" });
      return;
    }

    sendJson(res, 200, { ok: true });
    return;
  }

  res.setHeader("Allow", "GET, POST, DELETE");
  sendJson(res, 405, { error: "Method not allowed" });
};
