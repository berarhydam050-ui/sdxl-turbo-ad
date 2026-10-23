"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");

const STYLES = new Set(["none", "photo", "anime", "cyberpunk", "3d", "fantasy", "cinematic"]);
const RATIOS = new Set(["1:1", "9:16", "16:9"]);
const MAX_REF_IMAGES = 10;

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

async function logJobStart(jobId, telegramId) {
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey || !jobId) return { ok: false, reason: "missing config" };
  try {
    const res = await fetch(supabaseUrl + "/rest/v1/generation_costs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: "Bearer " + serviceKey,
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        job_id: jobId,
        telegram_id: telegramId,
        status: "pending",
        started_at: new Date().toISOString()
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return { ok: false, status: res.status, detail: detail.slice(0, 300) };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e).slice(0, 200) };
  }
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
    sendJson(res, 500, {
      error: "Server is missing configuration",
      missing: {
        endpoint: !endpoint,
        proxyKey: !proxyKey,
        proxySecret: !proxySecret,
        credits: !credits.configured()
      }
    });
    return;
  }

  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const style = STYLES.has(body.style) ? body.style : "none";
  const ratio = RATIOS.has(body.ratio) ? body.ratio : "1:1";

  let images = null;
  if (Array.isArray(body.images) && body.images.length) {
    images = body.images
      .filter((x) => typeof x === "string" && x.trim())
      .slice(0, MAX_REF_IMAGES);
    if (!images.length) images = null;
  }

  if (!prompt || prompt.length > 500) {
    sendJson(res, 400, { error: "Prompt must be 1 to 500 characters" });
    return;
  }

  let wallet;
  try {
    wallet = await credits.spend(user.id);
  } catch (error) {
    if (error.code === "insufficient") {
      sendJson(res, 402, { error: "Not enough credits." });
      return;
    }
    sendJson(res, 502, { error: "Could not check credits", detail: String(error.message || error).slice(0, 200) });
    return;
  }

  const payloadBody = { prompt, style, ratio };
  if (images) payloadBody.images = images;

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Modal-Key": proxyKey,
        "Modal-Secret": proxySecret
      },
      body: JSON.stringify(payloadBody),
      signal: AbortSignal.timeout(120000)
    });
  } catch (error) {
    await credits.refund(user.id).catch(() => {});
    const msg = String(error && error.message ? error.message : error).slice(0, 200);
    sendJson(res, 502, { error: "Could not reach Modal", detail: msg });
    return;
  }

  let payload;
  try {
    payload = await upstream.json();
  } catch (error) {
    await credits.refund(user.id).catch(() => {});
    sendJson(res, 502, { error: "Modal returned non-JSON", status: upstream.status });
    return;
  }

  if (!upstream.ok) {
    await credits.refund(user.id).catch(() => {});
    sendJson(res, upstream.status || 502, {
      error: payload.error || payload.detail || "Generation failed",
      status: upstream.status,
      payload: payload
    });
    return;
  }

  // MUST await — Vercel freezes the isolate after the response is sent
  if (payload && payload.job_id) {
    await logJobStart(payload.job_id, user.id);
  }

  sendJson(res, 200, { ...payload, ...wallet });
};
