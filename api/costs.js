"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { isOwner } = require("../lib/owners");
const { allow } = require("../lib/rate-limit");
const { UUID_RE, parseBody } = require("../lib/validate");

function indiaDayStart(now) {
  const shift = 5.5 * 60 * 60 * 1000;
  const ist = new Date(now.getTime() + shift);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - shift);
}

function jobFromUrl(url) {
  const match = String(url || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.png/i);
  return match && UUID_RE.test(match[1]) ? match[1].toLowerCase() : "";
}

async function sb(supabaseUrl, serviceKey, path, options) {
  const response = await fetch(supabaseUrl + path, {
    method: options && options.method,
    headers: Object.assign({
      apikey: serviceKey,
      Authorization: "Bearer " + serviceKey
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) {}
  return { ok: response.ok, data: data };
}

async function listPictures(supabaseUrl, serviceKey) {
  const full = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status,prompt,style,ratio,mode,image_url";
  const basic = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status";
  let listed = await sb(supabaseUrl, serviceKey, "/rest/v1/generation_costs?select=" + full + "&order=started_at.desc&limit=200");
  let ready = true;
  if (!listed.ok) {
    ready = false;
    listed = await sb(supabaseUrl, serviceKey, "/rest/v1/generation_costs?select=" + basic + "&order=started_at.desc&limit=200");
  }
  const saved = await sb(supabaseUrl, serviceKey, "/rest/v1/telegram_images?select=telegram_id,prompt,url,created_at&order=created_at.desc&limit=300");
  const stored = await sb(supabaseUrl, serviceKey, "/storage/v1/object/list/creations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prefix: "", limit: 100, offset: 0, sortBy: { column: "created_at", order: "desc" } })
  });
  const byId = new Map();
  (Array.isArray(listed.data) ? listed.data : []).forEach(function (row) {
    const jobId = String(row.job_id || "").toLowerCase();
    if (!UUID_RE.test(jobId)) return;
    let image = typeof row.image_url === "string" && row.image_url.indexOf("https://") === 0 ? row.image_url : "";
    if (!image && (row.status === "done" || !row.status)) {
      image = supabaseUrl + "/storage/v1/object/public/creations/" + jobId + ".png";
    }
    byId.set(jobId, {
      job_id: jobId,
      telegram_id: Number(row.telegram_id) > 0 ? row.telegram_id : "",
      started_at: row.started_at || "",
      status: row.status || "",
      prompt: typeof row.prompt === "string" ? row.prompt.slice(0, 500) : "",
      style: typeof row.style === "string" ? row.style.slice(0, 32) : "",
      ratio: typeof row.ratio === "string" ? row.ratio.slice(0, 8) : "",
      mode: row.mode === "hq" ? "hq" : (row.mode ? "fast" : ""),
      duration_sec: row.duration_sec,
      estimated_usd: row.estimated_usd,
      cold_start: row.cold_start === true,
      image_url: image
    });
  });
  (Array.isArray(saved.data) ? saved.data : []).forEach(function (row) {
    const id = jobFromUrl(row.url);
    if (!id) return;
    const prompt = typeof row.prompt === "string" ? row.prompt.slice(0, 500) : "";
    const current = byId.get(id);
    const image = supabaseUrl + "/storage/v1/object/public/creations/" + id + ".png";
    if (current) {
      if (!current.prompt && prompt) current.prompt = prompt;
      if (!current.image_url) current.image_url = image;
      if (!current.telegram_id && Number(row.telegram_id) > 0) current.telegram_id = row.telegram_id;
      return;
    }
    byId.set(id, {
      job_id: id,
      telegram_id: Number(row.telegram_id) > 0 ? row.telegram_id : "",
      started_at: row.created_at || "",
      status: "done",
      prompt: prompt,
      style: "",
      ratio: "",
      mode: "",
      duration_sec: null,
      estimated_usd: null,
      cold_start: false,
      image_url: image
    });
  });
  (Array.isArray(stored.data) ? stored.data : []).forEach(function (file) {
    const name = file && typeof file.name === "string" ? file.name : "";
    const id = jobFromUrl(name) || jobFromUrl(name + ".png");
    if (!id) return;
    const image = supabaseUrl + "/storage/v1/object/public/creations/" + id + ".png";
    const current = byId.get(id);
    if (current) {
      if (!current.image_url) current.image_url = image;
      if (!current.started_at && file.created_at) current.started_at = file.created_at;
      if (!current.status) current.status = "done";
      return;
    }
    byId.set(id, {
      job_id: id,
      telegram_id: "",
      started_at: file.created_at || "",
      status: "done",
      prompt: "",
      style: "",
      ratio: "",
      mode: "",
      duration_sec: null,
      estimated_usd: null,
      cold_start: false,
      image_url: image
    });
  });
  const items = Array.from(byId.values()).filter(function (item) { return item.image_url; }).sort(function (a, b) {
    return String(b.started_at || "").localeCompare(String(a.started_at || ""));
  });
  return { ready: ready, items: items };
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "GET" && req.method !== "DELETE") {
    res.setHeader("Allow", "GET, DELETE");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }
  if (!credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }
  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }
  if (!isOwner(user.id)) {
    sendJson(res, 403, { error: "Not available" });
    return;
  }
  if (!(await allow("costs:" + user.id, 30, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (req.method === "DELETE") {
    const body = parseBody(req);
    const jobId = typeof body.job_id === "string" ? body.job_id.trim().toLowerCase() : "";
    if (!UUID_RE.test(jobId)) {
      sendJson(res, 400, { error: "Missing picture" });
      return;
    }
    const imageUrl = supabaseUrl + "/storage/v1/object/public/creations/" + jobId + ".png";
    await sb(supabaseUrl, serviceKey, "/storage/v1/object/creations/" + jobId + ".png", { method: "DELETE" });
    await sb(supabaseUrl, serviceKey, "/rest/v1/telegram_images?url=eq." + encodeURIComponent(imageUrl), { method: "DELETE" });
    const removed = await sb(
      supabaseUrl,
      serviceKey,
      "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&select=job_id",
      { method: "DELETE", headers: { Prefer: "return=representation" } }
    );
    if (!removed.ok) {
      sendJson(res, 502, { error: "Could not delete" });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  try {
    const fullSelect = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status,prompt,style,ratio,mode,image_url";
    const basicSelect = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status";
    let activityReady = true;
    let listRes = await fetch(
      supabaseUrl + "/rest/v1/generation_costs?select=" + fullSelect + "&order=started_at.desc&limit=80",
      {
        headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey },
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!listRes.ok) {
      activityReady = false;
      listRes = await fetch(
        supabaseUrl + "/rest/v1/generation_costs?select=" + basicSelect + "&order=started_at.desc&limit=80",
        {
          headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey },
          signal: AbortSignal.timeout(8000)
        }
      );
    }
    if (!listRes.ok) {
      sendJson(res, 502, { error: "Could not read costs" });
      return;
    }
    const rows = await listRes.json();
    const done = (rows || []).filter(function (row) { return row.status === "done" && row.estimated_usd != null; });
    const now = new Date();
    const todayStart = indiaDayStart(now);
    const todayLabel = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "short",
      year: "numeric"
    }).format(now);
    let todayUsd = 0, todayCount = 0, todayCold = 0, allCold = 0;
    for (const row of done) {
      const usd = Number(row.estimated_usd) || 0;
      if (row.cold_start) allCold += 1;
      const t = row.finished_at ? new Date(row.finished_at) : new Date(row.started_at);
      if (t >= todayStart) {
        todayUsd += usd;
        todayCount += 1;
        if (row.cold_start) todayCold += 1;
      }
    }
    let totalUsd = 0, totalCount = 0;
    try {
      const aggRes = await fetch(
        supabaseUrl + "/rest/v1/generation_costs?select=estimated_usd,cold_start&status=eq.done",
        {
          headers: { apikey: serviceKey, Authorization: "Bearer " + serviceKey },
          signal: AbortSignal.timeout(8000)
        }
      );
      if (aggRes.ok) {
        const allDone = await aggRes.json();
        if (Array.isArray(allDone)) {
          allCold = 0;
          for (const row of allDone) {
            totalUsd += Number(row.estimated_usd) || 0;
            totalCount += 1;
            if (row.cold_start) allCold += 1;
          }
        }
      }
    } catch (error) {
      totalUsd = done.reduce(function (sum, row) { return sum + (Number(row.estimated_usd) || 0); }, 0);
      totalCount = done.length;
    }
    const pictures = await listPictures(supabaseUrl, serviceKey);
    sendJson(res, 200, {
      owner: true,
      ready: pictures.ready,
      activity_ready: pictures.ready,
      items: pictures.items,
      timezone: "Asia/Kolkata",
      today_label: todayLabel,
      rate_usd_per_sec: 0.000222,
      rate_note: "Modal L4",
      today: { images: todayCount, usd: Math.round(todayUsd * 1e6) / 1e6, cold_starts: todayCold },
      all_time: { images: totalCount, usd: Math.round(totalUsd * 1e6) / 1e6, cold_starts: allCold },
      recent: (rows || []).map(function (row) {
        const image = typeof row.image_url === "string" && row.image_url.indexOf("https://") === 0
          ? row.image_url.slice(0, 500)
          : "";
        return {
          job_id: row.job_id,
          telegram_id: row.telegram_id,
          started_at: row.started_at,
          finished_at: row.finished_at,
          duration_sec: row.duration_sec,
          estimated_usd: row.estimated_usd,
          cold_start: row.cold_start,
          status: row.status,
          prompt: typeof row.prompt === "string" ? row.prompt.slice(0, 500) : "",
          style: typeof row.style === "string" ? row.style.slice(0, 32) : "",
          ratio: typeof row.ratio === "string" ? row.ratio.slice(0, 8) : "",
          mode: row.mode === "hq" ? "hq" : (row.mode ? "fast" : ""),
          image_url: image
        };
      })
    });
  } catch (error) {
    sendJson(res, 502, { error: "Could not read costs" });
  }
};
