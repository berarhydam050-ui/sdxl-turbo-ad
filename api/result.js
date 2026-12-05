"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { verifyJobToken } = require("../lib/jobs");
const { UUID_RE } = require("../lib/validate");

const GPU_USD_PER_SEC = 0.000222;
const COLD_THRESHOLD_SEC = 55;

function jobIdFrom(req) {
  if (req.query && req.query.job_id) return String(req.query.job_id);
  const url = typeof req.url === "string" ? req.url : "";
  const q = url.indexOf("?");
  if (q === -1) return "";
  try {
    return new URLSearchParams(url.slice(q + 1)).get("job_id") || "";
  } catch (error) {
    return "";
  }
}

function jobTokenFrom(req) {
  const headers = (req && req.headers) || {};
  const header = headers["x-job-token"];
  if (typeof header === "string") return header;
  return "";
}

function serviceConfig() {
  return {
    supabaseUrl: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  };
}

async function supabaseFetch(path, options) {
  const cfg = serviceConfig();
  const response = await fetch(cfg.supabaseUrl + path, {
    method: options && options.method,
    headers: Object.assign({
      apikey: cfg.serviceKey,
      Authorization: "Bearer " + cfg.serviceKey
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) {}
  return { ok: response.ok, status: response.status, data: data };
}

async function claimFailure(jobId, telegramId) {
  const existing = await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&select=telegram_id,status&limit=1"
  );
  if (!existing.ok) return false;
  const row = Array.isArray(existing.data) ? existing.data[0] : null;
  if (!row) {
    const inserted = await supabaseFetch("/rest/v1/generation_costs", {
      method: "POST",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({
        job_id: jobId,
        telegram_id: telegramId,
        status: "failed",
        finished_at: new Date().toISOString()
      })
    });
    return inserted.ok;
  }
  if (Number(row.telegram_id) !== Number(telegramId) || row.status !== "pending") return false;
  const started = await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&select=started_at&status=eq.pending&limit=1"
  );
  const startedAt = started.ok && Array.isArray(started.data) && started.data[0] ? started.data[0].started_at : null;
  const finished = Date.now();
  const durationSec = startedAt ? Math.max(0.1, (finished - new Date(startedAt).getTime()) / 1000) : null;
  const patched = await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({
        finished_at: new Date(finished).toISOString(),
        duration_sec: durationSec == null ? null : Math.round(durationSec * 100) / 100,
        estimated_usd: durationSec == null ? null : Math.round(durationSec * GPU_USD_PER_SEC * 1e6) / 1e6,
        cold_start: durationSec != null && durationSec >= COLD_THRESHOLD_SEC,
        status: "failed"
      })
    }
  );
  return patched.ok && Array.isArray(patched.data) && patched.data.length === 1;
}

async function finalizeCost(jobId, telegramId, imageUrl) {
  const existing = await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending&select=telegram_id,started_at&limit=1"
  );
  if (!existing.ok || !Array.isArray(existing.data) || !existing.data.length) return;
  const row = existing.data[0];
  if (Number(row.telegram_id) !== Number(telegramId)) return;
  const started = new Date(row.started_at).getTime();
  const finished = Date.now();
  const durationSec = Math.max(0.1, (finished - started) / 1000);
  const patch = {
    finished_at: new Date(finished).toISOString(),
    duration_sec: Math.round(durationSec * 100) / 100,
    estimated_usd: Math.round(durationSec * GPU_USD_PER_SEC * 1e6) / 1e6,
    cold_start: durationSec >= COLD_THRESHOLD_SEC,
    status: "done"
  };
  if (typeof imageUrl === "string" && imageUrl.indexOf("https://") === 0) patch.image_url = imageUrl.slice(0, 500);
  const saved = await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(patch)
    }
  );
  if (saved.ok || !patch.image_url) return;
  delete patch.image_url;
  await supabaseFetch(
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(patch)
    }
  );
}

async function fetchModalResult(endpoint, jobId, proxyKey, proxySecret, retries) {
  let lastError = null;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fetch(endpoint + "?job_id=" + encodeURIComponent(jobId), {
        headers: {
          "Modal-Key": proxyKey,
          "Modal-Secret": proxySecret
        },
        signal: AbortSignal.timeout(45000)
      });
    } catch (error) {
      lastError = error;
      if (i < retries) await new Promise(function (resolve) { setTimeout(resolve, 800 * (i + 1)); });
    }
  }
  throw lastError || new Error("Modal result unreachable");
}

async function uploadToSupabase(supabaseUrl, serviceKey, path, bytes, retries) {
  for (let i = 0; i <= retries; i++) {
    try {
      const upload = await fetch(supabaseUrl + "/storage/v1/object/creations/" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + serviceKey,
          apikey: serviceKey,
          "Content-Type": "image/png",
          "x-upsert": "true",
          "cache-control": "public, max-age=31536000"
        },
        body: bytes,
        signal: AbortSignal.timeout(45000)
      });
      if (upload.ok) return true;
      if ((upload.status >= 500 || upload.status === 429) && i < retries) {
        await new Promise(function (resolve) { setTimeout(resolve, 600 * (i + 1)); });
        continue;
      }
      return false;
    } catch (error) {
      if (i < retries) await new Promise(function (resolve) { setTimeout(resolve, 600 * (i + 1)); });
    }
  }
  return false;
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }

  const endpoint = process.env.MODAL_RESULT_URL;
  const proxyKey = process.env.MODAL_TOKEN_ID;
  const proxySecret = process.env.MODAL_TOKEN_SECRET;
  const cfg = serviceConfig();
  const jobId = jobIdFrom(req);
  if (!endpoint || !proxyKey || !proxySecret || !cfg.supabaseUrl || !cfg.serviceKey) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }
  if (!UUID_RE.test(jobId) || !verifyJobToken(jobId, user.id, jobTokenFrom(req))) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  let upstream;
  try {
    upstream = await fetchModalResult(endpoint, jobId, proxyKey, proxySecret, 2);
  } catch (error) {
    sendJson(res, 502, { error: "Still working. Try again." });
    return;
  }

  if (upstream.status === 204) {
    res.status(204).end();
    return;
  }

  if (!upstream.ok) {
    let balance;
    try {
      if (await claimFailure(jobId, user.id)) {
        const wallet = await credits.refund(user.id);
        balance = wallet.balance;
      }
    } catch (error) {}
    sendJson(res, 502, balance == null ? { error: "Generation failed" } : { error: "Generation failed", balance: balance });
    return;
  }

  let bytes;
  try {
    bytes = Buffer.from(await upstream.arrayBuffer());
  } catch (error) {
    sendJson(res, 502, { error: "Could not read image" });
    return;
  }
  if (!bytes || bytes.length < 100 || bytes.length > 12 * 1024 * 1024) {
    sendJson(res, 502, { error: "Empty image" });
    return;
  }

  const path = jobId + ".png";
  const uploaded = await uploadToSupabase(cfg.supabaseUrl, cfg.serviceKey, path, bytes, 2);
  if (!uploaded) {
    sendJson(res, 502, { error: "Could not store the image" });
    return;
  }

  const imageUrl = cfg.supabaseUrl + "/storage/v1/object/public/creations/" + path;
  await finalizeCost(jobId, user.id, imageUrl);
  sendJson(res, 200, { url: imageUrl });
};
