"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");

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

  sendJson(res, 200, {
    url: supabaseUrl + "/storage/v1/object/public/creations/" + path
  });
};
