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

function rowView(row, base) {
  let image = typeof row.image_url === "string" && row.image_url.indexOf("https://") === 0
    ? row.image_url.slice(0, 500)
    : "";
  if (!image && row.status === "done" && UUID_RE.test(String(row.job_id || ""))) {
    image = base + "/storage/v1/object/public/creations/" + row.job_id + ".png";
  }
  return {
    job_id: row.job_id,
    telegram_id: row.telegram_id,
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
    let listed = await rest("/rest/v1/generation_costs?select=" + full + "&order=started_at.desc&limit=100");
    let ready = true;
    if (!listed.ok) {
      ready = false;
      listed = await rest("/rest/v1/generation_costs?select=" + basic + "&order=started_at.desc&limit=100");
    }
    if (!listed.ok) {
      sendJson(res, 200, { owner: true, ready: false, items: [] });
      return;
    }
    const items = (Array.isArray(listed.data) ? listed.data : []).map(function (row) {
      return rowView(row, cfg.url);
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
