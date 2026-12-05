"use strict";

const { userFromRequest } = require("../lib/telegram");
const { sendJson, guard } = require("../lib/http");
const { isOwner } = require("../lib/owners");
const { allow } = require("../lib/rate-limit");
const { UUID_RE, parseBody } = require("../lib/validate");

function service() {
  return {
    url: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
    key: process.env.SUPABASE_SERVICE_ROLE_KEY || ""
  };
}

async function rest(path, options) {
  const cfg = service();
  const response = await fetch(cfg.url + path, {
    method: options && options.method,
    headers: Object.assign({
      apikey: cfg.key,
      Authorization: "Bearer " + cfg.key
    }, (options && options.headers) || {}),
    body: options && options.body,
    signal: AbortSignal.timeout(8000)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (error) {}
  return { ok: response.ok, status: response.status, data: data };
}

function jobFromUrl(url) {
  const match = String(url || "").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.png/i);
  return match && UUID_RE.test(match[1]) ? match[1].toLowerCase() : "";
}

function emptyItem(jobId, base) {
  return {
    job_id: jobId,
    telegram_id: "",
    started_at: "",
    finished_at: "",
    duration_sec: null,
    estimated_usd: null,
    cold_start: false,
    status: "done",
    prompt: "",
    style: "",
    ratio: "",
    mode: "",
    image_url: base + "/storage/v1/object/public/creations/" + jobId + ".png"
  };
}

function rowView(row, base) {
  const jobId = String(row.job_id || "").toLowerCase();
  let image = typeof row.image_url === "string" && row.image_url.indexOf("https://") === 0
    ? row.image_url.slice(0, 500)
    : "";
  if (!image && row.status === "done" && UUID_RE.test(jobId)) {
    image = base + "/storage/v1/object/public/creations/" + jobId + ".png";
  }
  return {
    job_id: jobId,
    telegram_id: Number(row.telegram_id) > 0 ? row.telegram_id : "",
    started_at: row.started_at,
    finished_at: row.finished_at,
    duration_sec: row.duration_sec,
    estimated_usd: row.estimated_usd,
    cold_start: row.cold_start === true,
    status: row.status || "",
    prompt: typeof row.prompt === "string" ? row.prompt.slice(0, 500) : "",
    style: typeof row.style === "string" ? row.style.slice(0, 32) : "",
    ratio: typeof row.ratio === "string" ? row.ratio.slice(0, 8) : "",
    mode: row.mode === "hq" ? "hq" : (row.mode ? "fast" : ""),
    image_url: image
  };
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  const cfg = service();
  if (!process.env.TELEGRAM_BOT_TOKEN || !cfg.url || !cfg.key) {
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
  if (!(await allow("made:" + user.id, 30, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }

  if (req.method === "GET") {
    const full = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status,prompt,style,ratio,mode,image_url";
    const basic = "job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status";
    let listed = await rest("/rest/v1/generation_costs?select=" + full + "&order=started_at.desc&limit=200");
    let ready = true;
    if (!listed.ok) {
      ready = false;
      listed = await rest("/rest/v1/generation_costs?select=" + basic + "&order=started_at.desc&limit=200");
    }
    const saved = await rest("/rest/v1/telegram_images?select=telegram_id,prompt,url,created_at&order=created_at.desc&limit=300");
    const stored = await rest("/storage/v1/object/list/creations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefix: "", limit: 100, offset: 0, sortBy: { column: "created_at", order: "desc" } })
    });
    const storedMore = await rest("/storage/v1/object/list/creations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefix: "", limit: 100, offset: 100, sortBy: { column: "created_at", order: "desc" } })
    });
    if (!listed.ok && !saved.ok && !stored.ok && !storedMore.ok) {
      sendJson(res, 200, { owner: true, ready: false, items: [] });
      return;
    }
    const byId = new Map();
    (Array.isArray(listed.data) ? listed.data : []).forEach(function (row) {
      const view = rowView(row, cfg.url);
      if (!UUID_RE.test(view.job_id)) return;
      byId.set(view.job_id, view);
    });
    (Array.isArray(saved.data) ? saved.data : []).forEach(function (row) {
      const id = jobFromUrl(row.url);
      if (!id) return;
      const prompt = typeof row.prompt === "string" ? row.prompt.slice(0, 500) : "";
      const current = byId.get(id);
      if (current) {
        if (!current.prompt && prompt) current.prompt = prompt;
        if (!current.image_url) current.image_url = cfg.url + "/storage/v1/object/public/creations/" + id + ".png";
        if (!current.telegram_id && Number(row.telegram_id) > 0) current.telegram_id = row.telegram_id;
        return;
      }
      const item = emptyItem(id, cfg.url);
      item.prompt = prompt;
      item.started_at = row.created_at || "";
      if (Number(row.telegram_id) > 0) item.telegram_id = row.telegram_id;
      byId.set(id, item);
    });
    const files = []
      .concat(Array.isArray(stored.data) ? stored.data : [])
      .concat(Array.isArray(storedMore.data) ? storedMore.data : []);
    files.forEach(function (file) {
      const name = file && typeof file.name === "string" ? file.name : "";
      const id = jobFromUrl(name) || jobFromUrl(name + ".png");
      if (!id) return;
      const current = byId.get(id);
      if (current) {
        if (!current.image_url) current.image_url = cfg.url + "/storage/v1/object/public/creations/" + id + ".png";
        if (!current.started_at && file.created_at) current.started_at = file.created_at;
        return;
      }
      const item = emptyItem(id, cfg.url);
      item.started_at = file.created_at || "";
      byId.set(id, item);
    });
    const items = Array.from(byId.values()).sort(function (a, b) {
      return String(b.started_at || "").localeCompare(String(a.started_at || ""));
    });
    sendJson(res, 200, { owner: true, ready: ready, items: items });
    return;
  }

  if (req.method === "DELETE") {
    const body = parseBody(req);
    const jobId = typeof body.job_id === "string" ? body.job_id.trim() : "";
    if (!UUID_RE.test(jobId)) {
      sendJson(res, 400, { error: "Missing picture" });
      return;
    }
    const imageUrl = cfg.url + "/storage/v1/object/public/creations/" + jobId + ".png";
    await rest("/storage/v1/object/creations/" + jobId + ".png", { method: "DELETE" });
    await rest("/rest/v1/telegram_images?url=eq." + encodeURIComponent(imageUrl), { method: "DELETE" });
    const removed = await rest(
      "/rest/v1/generation_costs?job_id=eq." + encodeURIComponent(jobId) + "&select=job_id",
      {
        method: "DELETE",
        headers: { Prefer: "return=representation" }
      }
    );
    if (!removed.ok) {
      sendJson(res, 502, { error: "Could not delete" });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  res.setHeader("Allow", "GET, DELETE");
  sendJson(res, 405, { error: "Method not allowed" });
};
