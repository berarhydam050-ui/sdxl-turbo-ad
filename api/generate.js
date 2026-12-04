"use strict";

const { userFromRequest } = require("../lib/telegram");
const credits = require("../lib/credits");
const ads = require("../lib/ads");
const { sendJson, guard } = require("../lib/http");
const { jobToken } = require("../lib/jobs");
const { isOwner } = require("../lib/owners");
const { allow } = require("../lib/rate-limit");
const { STYLES, RATIOS, cleanPrompt, parseBody, refImages } = require("../lib/validate");

function indiaDayStart(now) {
  const shift = 5.5 * 60 * 60 * 1000;
  const ist = new Date(now.getTime() + shift);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - shift);
}

async function logJobStart(jobId, telegramId) {
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey || !jobId) return false;
  try {
    const response = await fetch(supabaseUrl + "/rest/v1/generation_costs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: "Bearer " + serviceKey,
        Prefer: "return=minimal"
      },
      body: JSON.stringify({
        job_id: jobId,
        telegram_id: telegramId,
        status: "pending",
        started_at: new Date().toISOString()
      }),
      signal: AbortSignal.timeout(8000)
    });
    return response.ok;
  } catch (error) {
    return false;
  }
}

async function countSince(telegramId, sinceIso) {
  const supabaseUrl = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) return null;
  try {
    const response = await fetch(
      supabaseUrl + "/rest/v1/generation_costs?telegram_id=eq." + telegramId +
        "&started_at=gte." + encodeURIComponent(sinceIso) + "&select=job_id&limit=80",
      {
        headers: {
          apikey: serviceKey,
          Authorization: "Bearer " + serviceKey
        },
        signal: AbortSignal.timeout(8000)
      }
    );
    if (!response.ok) return null;
    const rows = await response.json();
    return Array.isArray(rows) ? rows.length : null;
  } catch (error) {
    return null;
  }
}

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const endpoint = process.env.MODAL_ENDPOINT_URL;
  const proxyKey = process.env.MODAL_TOKEN_ID;
  const proxySecret = process.env.MODAL_TOKEN_SECRET;
  if (!endpoint || !proxyKey || !proxySecret || !credits.configured()) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  const user = userFromRequest(req, process.env.TELEGRAM_BOT_TOKEN);
  if (!user) {
    sendJson(res, 401, { error: "Open Stillframe from the Telegram bot." });
    return;
  }

  const owner = isOwner(user.id);
  const perMinute = owner ? 12 : 4;
  if (!(await allow("gen:" + user.id, perMinute, 60))) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  const recent = await countSince(user.id, new Date(Date.now() - 60000).toISOString());
  if (recent !== null && recent >= perMinute) {
    sendJson(res, 429, { error: "Too many requests. Wait a minute." });
    return;
  }
  if (!owner) {
    const today = await countSince(user.id, indiaDayStart(new Date()).toISOString());
    if (today !== null && today >= 60) {
      sendJson(res, 429, { error: "Daily generation limit reached." });
      return;
    }
  }

  const body = parseBody(req);
  const prompt = cleanPrompt(body.prompt);
  const style = STYLES.has(body.style) ? body.style : "none";
  const ratio = RATIOS.has(body.ratio) ? body.ratio : "1:1";
  const refs = refImages(body.images);
  // Free / ad path disabled — Stars only (2 fast / 4 HQ)
  const tier = "paid";
  const mode = body.mode === "hq" ? "hq" : "fast";
  const ymid = typeof body.ymid === "string" ? body.ymid.trim() : "";
  if (refs.error) {
    sendJson(res, 400, { error: refs.error });
    return;
  }
  if (!prompt || prompt.length > 500) {
    sendJson(res, 400, { error: "Prompt must be 1 to 500 characters" });
    return;
  }

  // Free + paid-fast → 4 steps (cheap T4 turbo). HQ → 50 steps Flux.
  const steps = tier === "free" || mode === "fast" ? 4 : 50;
  const starCost = tier === "free" ? 0 : (mode === "hq" ? credits.COST_HQ : credits.COST_FAST);

  let wallet;
  if (tier === "free") {
    if (!process.env.MONETAG_POSTBACK_SECRET) {
      sendJson(res, 503, { error: "Free ads are not configured yet." });
      return;
    }
    if (!ads.YMID_RE.test(ymid)) {
      sendJson(res, 400, { error: "See the full ad" });
      return;
    }
    const claimed = await ads.claimWithWait(ymid, user.id);
    if (!claimed || !claimed.ok) {
      sendJson(res, 402, {
        error: "See the full ad"
      });
      return;
    }
    wallet = await credits.readWallet(user.id);
  } else {
    try {
      wallet = await credits.spend(user.id, starCost);
    } catch (error) {
      if (error.code === "insufficient") {
        sendJson(res, 402, { error: "Not enough credits. Need " + starCost + " ⭐ for this mode." });
        return;
      }
      sendJson(res, 502, { error: "Could not check credits" });
      return;
    }
  }

  const payloadBody = { prompt: prompt, style: style, ratio: ratio, steps: steps };
  if (refs.images) payloadBody.images = refs.images;

  async function undo() {
    if (tier === "free") await ads.release(ymid);
    else await credits.refund(user.id, starCost).catch(function () {});
  }

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Modal-Key": proxyKey,
        "Modal-Secret": proxySecret
      },
      body: JSON.stringify(payloadBody),
      signal: AbortSignal.timeout(120000)
    });
  } catch (error) {
    await undo();
    sendJson(res, 502, { error: "Could not reach the image service" });
    return;
  }

  let payload;
  try {
    payload = await upstream.json();
  } catch (error) {
    await undo();
    sendJson(res, 502, { error: "Image service returned an invalid response" });
    return;
  }

  if (!upstream.ok || !payload || typeof payload.job_id !== "string") {
    await undo();
    sendJson(res, 502, { error: "Generation failed" });
    return;
  }

  const jobId = payload.job_id;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(jobId)) {
    await undo();
    sendJson(res, 502, { error: "Generation failed" });
    return;
  }

  await logJobStart(jobId, user.id);
  sendJson(res, 200, {
    job_id: jobId,
    job_token: jobToken(jobId, user.id),
    balance: wallet.balance,
    images_left: wallet.images_left,
    cost: tier === "free" ? 0 : wallet.cost,
    unlimited: wallet.unlimited === true,
    tier: tier,
    mode: tier === "free" ? "fast" : mode,
    steps: steps
  });
};
