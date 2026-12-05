"use strict";

const GPU_USD_PER_SEC = 0.000222;
const COLD_THRESHOLD_SEC = 55;

function serviceConfig() {
  return {
    supabaseUrl: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
    resultUrl: process.env.MODAL_RESULT_URL || "",
    proxyKey: process.env.MODAL_TOKEN_ID || "",
    proxySecret: process.env.MODAL_TOKEN_SECRET || ""
  };
}

async function supabaseFetch(cfg, path, options) {
  const response = await fetch(cfg.supabaseUrl + path, {
    method: options && options.method,
    headers: Object.assign({
      apikey: cfg.serviceKey,
      Authorization: "Bearer " + cfg.serviceKey
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(12000)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) {}
  return { ok: response.ok, status: response.status, data: data };
}

async function finalizeCost(cfg, jobId, telegramId, imageUrl) {
  const existing = await supabaseFetch(
    cfg,
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending&select=telegram_id,started_at&limit=1"
  );
  if (!existing.ok || !Array.isArray(existing.data) || !existing.data.length) return;
  const row = existing.data[0];
  if (telegramId && Number(row.telegram_id) !== Number(telegramId)) return;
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
  if (typeof imageUrl === "string" && imageUrl.indexOf("https://") === 0) {
    patch.image_url = imageUrl.slice(0, 500);
  }
  const saved = await supabaseFetch(
    cfg,
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(patch)
    }
  );
  if (saved.ok || !patch.image_url) return true;
  delete patch.image_url;
  await supabaseFetch(
    cfg,
    "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&status=eq.pending",
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify(patch)
    }
  );
  return true;
}

async function uploadPng(cfg, jobId, bytes) {
  const path = jobId + ".png";
  for (let i = 0; i < 3; i++) {
    try {
      const upload = await fetch(cfg.supabaseUrl + "/storage/v1/object/creations/" + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + cfg.serviceKey,
          apikey: cfg.serviceKey,
          "Content-Type": "image/png",
          "x-upsert": "true",
          "cache-control": "public, max-age=31536000"
        },
        body: bytes,
        signal: AbortSignal.timeout(45000)
      });
      if (upload.ok) return cfg.supabaseUrl + "/storage/v1/object/public/creations/" + path;
      if ((upload.status >= 500 || upload.status === 429) && i < 2) {
        await new Promise(function (resolve) { setTimeout(resolve, 600 * (i + 1)); });
        continue;
      }
      return "";
    } catch (error) {
      if (i < 2) await new Promise(function (resolve) { setTimeout(resolve, 600 * (i + 1)); });
    }
  }
  return "";
}

async function storageHasImage(cfg, jobId) {
  const url = cfg.supabaseUrl + "/storage/v1/object/public/creations/" + jobId + ".png";
  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) return url;
  } catch (error) {}
  return "";
}

async function fetchModalOnce(cfg, jobId) {
  const response = await fetch(cfg.resultUrl + "?job_id=" + encodeURIComponent(jobId), {
    headers: {
      "Modal-Key": cfg.proxyKey,
      "Modal-Secret": cfg.proxySecret
    },
    signal: AbortSignal.timeout(45000)
  });
  return response;
}

/** Try once: storage, then Modal. Returns image URL or "". */
async function persistOnce(jobId, telegramId) {
  const cfg = serviceConfig();
  if (!cfg.supabaseUrl || !cfg.serviceKey) return "";
  const existing = await storageHasImage(cfg, jobId);
  if (existing) {
    await finalizeCost(cfg, jobId, telegramId, existing);
    return existing;
  }
  if (!cfg.resultUrl || !cfg.proxyKey || !cfg.proxySecret) return "";
  let upstream;
  try {
    upstream = await fetchModalOnce(cfg, jobId);
  } catch (error) {
    return "";
  }
  if (upstream.status === 204) return "";
  if (!upstream.ok) return "";
  let bytes;
  try {
    bytes = Buffer.from(await upstream.arrayBuffer());
  } catch (error) {
    return "";
  }
  if (!bytes || bytes.length < 100 || bytes.length > 12 * 1024 * 1024) return "";
  const imageUrl = await uploadPng(cfg, jobId, bytes);
  if (!imageUrl) return "";
  await finalizeCost(cfg, jobId, telegramId, imageUrl);
  return imageUrl;
}

/** Keep trying until the GPU is done or the time limit is hit. */
async function pollAndPersist(jobId, telegramId, maxMs) {
  const deadline = Date.now() + (maxMs || 90000);
  while (Date.now() < deadline) {
    const url = await persistOnce(jobId, telegramId);
    if (url) return url;
    await new Promise(function (resolve) { setTimeout(resolve, 2500); });
  }
  return "";
}

/** Save a few pending jobs (for Activity / recovery). */
async function rescuePending(limit) {
  const cfg = serviceConfig();
  if (!cfg.supabaseUrl || !cfg.serviceKey || !cfg.resultUrl) return 0;
  const since = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
  const listed = await supabaseFetch(
    cfg,
    "/rest/v1/generation_costs?status=eq.pending&started_at=gte." + encodeURIComponent(since) +
      "&select=job_id,telegram_id&order=started_at.desc&limit=" + (limit || 3)
  );
  if (!listed.ok || !Array.isArray(listed.data) || !listed.data.length) return 0;
  let saved = 0;
  for (let i = 0; i < listed.data.length; i++) {
    const row = listed.data[i];
    if (!row || !row.job_id) continue;
    const url = await persistOnce(row.job_id, row.telegram_id);
    if (url) saved += 1;
  }
  return saved;
}

module.exports = {
  persistOnce,
  pollAndPersist,
  rescuePending,
  storageHasImage,
  serviceConfig
};
