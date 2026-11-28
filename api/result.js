"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");

// Modal list price for L4 (matches pricing page)
const GPU_USD_PER_SEC = 0.000222;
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
    const estimatedUsd = Math.round(durationSec * GPU_USD_PER_SEC * 1e6) / 1e6;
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

async function fetchModalResult(endpoint, jobId, proxyKey, proxySecret, retries) {
  let lastError = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const upstream = await fetch(endpoint + "?job_id=" + encodeURIComponent(jobId), {
        headers: {
          "Modal-Key": proxyKey,
          "Modal-Secret": proxySecret
        },
        signal: AbortSignal.timeout(45000)
      });
      return upstream;
    } catch (error) {
      lastError = error;
      if (i < retries) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
      }
    }
  }
  throw lastError || new Error("Modal result unreachable");
}

async function uploadToSupabase(supabaseUrl, serviceKey, path, bytes, retries) {
  let lastStatus = 0;
  let lastDetail = "";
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
      if (upload.ok) return { ok: true };
      lastStatus = upload.status;
      lastDetail = (await upload.text().catch(() => "")).slice(0, 200);
      // 409 / already exists is fine with upsert, but treat other non-ok as retryable when possible
      if (upload.status >= 500 || upload.status === 429) {
        if (i < retries) await new Promise((r) => setTimeout(r, 600 * (i + 1)));
        continue;
      }
      return { ok: false, status: lastStatus, detail: lastDetail };
    } catch (error) {
      lastDetail = String(error && error.message ? error.message : error).slice(0, 200);
      if (i < retries) await new Promise((r) => setTimeout(r, 600 * (i + 1)));
    }
  }
  return { ok: false, status: lastStatus || 502, detail: lastDetail || "upload failed" };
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
    upstream = await fetchModalResult(endpoint, jobId, proxyKey, proxySecret, 2);
  } catch (error) {
    // Transient network — tell client to keep polling (same as 204)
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

  let bytes;
  try {
    bytes = Buffer.from(await upstream.arrayBuffer());
  } catch (error) {
    sendJson(res, 502, { error: "Could not read image from Modal" });
    return;
  }

  if (!bytes || bytes.length < 100) {
    sendJson(res, 502, { error: "Empty image from Modal" });
    return;
  }

  const path = jobId + ".png";
  const upload = await uploadToSupabase(supabaseUrl, serviceKey, path, bytes, 2);

  if (!upload.ok) {
    // Image is still in Modal Dict (we no longer delete on read),
    // so the next poll can retry the upload successfully.
    sendJson(res, 502, {
      error: "Could not store the image",
      detail: upload.detail || "",
      status: upload.status || 502
    });
    return;
  }

  await finalizeCost(jobId, "done");

  sendJson(res, 200, {
    url: supabaseUrl + "/storage/v1/object/public/creations/" + path
  });
};
