"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const { sendJson, guard } = require("../lib/http");
const { isOwner } = require("../lib/owners");
const { allow } = require("../lib/rate-limit");

function indiaDayStart(now) {
  const shift = 5.5 * 60 * 60 * 1000;
  const ist = new Date(now.getTime() + shift);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - shift);
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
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
  if (!(await allow("costs:" + user.id, 20, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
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
    sendJson(res, 200, {
      owner: true,
      activity_ready: activityReady,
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
