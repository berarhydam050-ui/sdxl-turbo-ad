"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");

// Only the owner (unlimited ID) can see real cost data
const OWNER_IDS = new Set([6187218793]);

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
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

  if (!OWNER_IDS.has(Number(user.id))) {
    sendJson(res, 403, { error: "Not available" });
    return;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  try {
    const listRes = await fetch(
      supabaseUrl +
        "/rest/v1/generation_costs?select=job_id,telegram_id,started_at,finished_at,duration_sec,estimated_usd,cold_start,status&order=started_at.desc&limit=50",
      {
        headers: {
          apikey: serviceKey,
          Authorization: "Bearer " + serviceKey
        },
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!listRes.ok) {
      const detail = await listRes.text().catch(() => "");
      sendJson(res, 502, { error: "Could not read costs", detail: detail.slice(0, 200) });
      return;
    }
    const rows = await listRes.json();

    const done = (rows || []).filter((r) => r.status === "done" && r.estimated_usd != null);
    const now = new Date();
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    let todayUsd = 0;
    let todayCount = 0;
    let todayCold = 0;
    let allCold = 0;

    for (const r of done) {
      const usd = Number(r.estimated_usd) || 0;
      if (r.cold_start) allCold += 1;
      const t = r.finished_at ? new Date(r.finished_at) : new Date(r.started_at);
      if (t >= todayStart) {
        todayUsd += usd;
        todayCount += 1;
        if (r.cold_start) todayCold += 1;
      }
    }

    let totalUsd = 0;
    let totalCount = 0;
    try {
      const aggRes = await fetch(
        supabaseUrl +
          "/rest/v1/generation_costs?select=estimated_usd,cold_start&status=eq.done",
        {
          headers: {
            apikey: serviceKey,
            Authorization: "Bearer " + serviceKey
          },
          signal: AbortSignal.timeout(8000)
        }
      );
      if (aggRes.ok) {
        const allDone = await aggRes.json();
        if (Array.isArray(allDone)) {
          allCold = 0;
          for (const r of allDone) {
            totalUsd += Number(r.estimated_usd) || 0;
            totalCount += 1;
            if (r.cold_start) allCold += 1;
          }
        }
      }
    } catch (e) {
      totalUsd = done.reduce(function (s, r) { return s + (Number(r.estimated_usd) || 0); }, 0);
      totalCount = done.length;
    }

    sendJson(res, 200, {
      owner: true,
      rate_usd_per_sec: 0.000583,
      rate_note: "Modal A100 40GB (matches Usage page)",
      today: {
        images: todayCount,
        usd: Math.round(todayUsd * 1e6) / 1e6,
        cold_starts: todayCold
      },
      all_time: {
        images: totalCount,
        usd: Math.round(totalUsd * 1e6) / 1e6,
        cold_starts: allCold
      },
      recent: (rows || []).map((r) => ({
        job_id: r.job_id,
        telegram_id: r.telegram_id,
        started_at: r.started_at,
        finished_at: r.finished_at,
        duration_sec: r.duration_sec,
        estimated_usd: r.estimated_usd,
        cold_start: r.cold_start,
        status: r.status
      }))
    });
  } catch (error) {
    sendJson(res, 502, { error: "Could not read costs" });
  }
};
