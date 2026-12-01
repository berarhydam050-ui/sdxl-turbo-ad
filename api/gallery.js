"use strict";

const { userFromRequest } = require("../lib/telegram");
const { sendJson, guard } = require("../lib/http");
const { allow } = require("../lib/rate-limit");
const { UUID_RE, cleanPrompt, parseBody, publicCreationUrl } = require("../lib/validate");

async function supabaseFetch(path, options) {
  const response = await fetch(process.env.SUPABASE_URL.replace(/\/$/, "") + path, {
    method: options && options.method,
    headers: Object.assign({
      "Content-Type": "application/json",
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + process.env.SUPABASE_SERVICE_ROLE_KEY
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) {}
  return { ok: response.ok, data: data };
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    sendJson(res, 500, { error: "Server not configured" });
    return;
  }
  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }
  if (!(await allow("gallery:" + user.id, 30, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  const telegramId = user.id;

  if (req.method === "GET") {
    const result = await supabaseFetch(
      "/rest/v1/telegram_images?telegram_id=eq." + telegramId + "&order=created_at.desc&select=id,prompt,url,created_at&limit=100"
    );
    if (!result.ok) {
      sendJson(res, 502, { error: "Could not load gallery" });
      return;
    }
    const images = (Array.isArray(result.data) ? result.data : []).map(function (row) {
      return {
        id: row.id,
        prompt: typeof row.prompt === "string" ? row.prompt.slice(0, 300) : "",
        url: publicCreationUrl(row.url, process.env.SUPABASE_URL) || "",
        created_at: row.created_at
      };
    }).filter(function (row) { return row.url; });
    sendJson(res, 200, { images: images });
    return;
  }

  if (req.method === "POST") {
    const body = parseBody(req);
    const url = publicCreationUrl(body.url, process.env.SUPABASE_URL);
    const prompt = cleanPrompt(body.prompt).slice(0, 300);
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
    sendJson(res, 200, {
      ok: true,
      image: saved ? { id: saved.id, prompt: saved.prompt, url: url, created_at: saved.created_at } : null
    });
    return;
  }

  if (req.method === "DELETE") {
    const body = parseBody(req);
    const id = typeof body.id === "string" ? body.id : "";
    if (!UUID_RE.test(id)) {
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
