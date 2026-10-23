"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");

// Modal list price for A100 40GB (matches your Usage page: A100_40GB)
const A100_USD_PER_SEC = 0.000583;
// Heuristic: wall time above this is treated as cold start (wake + gen)
const COLD_THRESHOLD_SEC = 55;

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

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

async function finalizeCost(jobId, status) {
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey || !jobId) return;

  try {
    const getRes = await fetch(
      supabaseUrl + "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&select=started_at,status&limit=1",
      {
        headers: {
          apikey: serviceKey,
          Authorization: "Bearer " + serviceKey
        },
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!getRes.ok) return;
    const rows = await getRes.json();
    if (!Array.isArray(rows) || !rows.length) return;
    const row = rows[0];
    if (row.status !== "pending") return;

    const started = new Date(row.started_at).getTime();
    const finished = Date.now();
    const durationSec = Math.max(0.1, (finished - started) / 1000);
    const estimatedUsd = Math.round(durationSec * A100_USD_PER_SEC * 1e6) / 1e6;
    const coldStart = durationSec >= COLD_THRESHOLD_SEC;

    await fetch(
      supabaseUrl + "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId),
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          apikey: serviceKey,
          Authorization: "Bearer " + serviceKey,
          Prefer: "return=minimal"
        },
        body: JSON.stringify({
          finished_at: new Date(finished).toISOString(),
          duration_sec: Math.round(durationSec * 100) / 100,
          estimated_usd: estimatedUsd,
          cold_start: coldStart,
          status: status
        }),
        signal: AbortSignal.timeout(8000)
      }
    );
  } catch (e) {
    // best-effort
  }
}

module.exports = async function handler(req, res) {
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
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const jobId = jobIdFrom(req);

  if (!endpoint || !proxyKey || !proxySecret || !supabaseUrl || !serviceKey) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
    sendJson(res, 400, { error: "Bad job id" });
    return;
  }

  let upstream;
  try {
    upstream = await fetch(endpoint + "?job_id=" + encodeURIComponent(jobId), {
      headers: {
        "Modal-Key": proxyKey,
        "Modal-Secret": proxySecret
      },
      signal: AbortSignal.timeout(45000)
    });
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
      const wallet = await credits.refund(user.id);
      balance = wallet.balance;
    } catch (error) {}
    await finalizeCost(jobId, "failed");
    sendJson(res, 502, { error: "Generation failed", balance });
    return;
  }

  const bytes = Buffer.from(await upstream.arrayBuffer());
  const path = jobId + ".png";
  let upload;
  try {
    upload = await fetch(supabaseUrl + "/storage/v1/object/creations/" + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + serviceKey,
        apikey: serviceKey,
        "Content-Type": "image/png",
        "x-upsert": "true",
        "cache-control": "public, max-age=31536000"
      },
      body: bytes,
      signal: AbortSignal.timeout(30000)
    });
  } catch (error) {
    sendJson(res, 502, { error: "Could not store the image" });
    return;
  }

  if (!upload.ok) {
    const detail = await upload.text().catch(() => "");
    sendJson(res, 502, { error: "Could not store the image", detail: detail.slice(0, 200) });
    return;
  }

  // MUST await so cost is written before the serverless function freezes
  await finalizeCost(jobId, "done");

  sendJson(res, 200, {
    url: supabaseUrl + "/storage/v1/object/public/creations/" + path
  });
};
