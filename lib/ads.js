"use strict";

const YMID_RE = /^[A-Za-z0-9_-]{8,80}$/;

function headers() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    "Content-Type": "application/json",
    apikey: key,
    Authorization: "Bearer " + key
  };
}

function base() {
  return (process.env.SUPABASE_URL || "").replace(/\/$/, "");
}

async function recordValued(ymid) {
  const response = await fetch(base() + "/rest/v1/ad_rewards", {
    method: "POST",
    headers: Object.assign(headers(), { Prefer: "resolution=ignore-duplicates,return=minimal" }),
    body: JSON.stringify({ ymid: ymid, status: "valued" }),
    signal: AbortSignal.timeout(8000)
  });
  return response.ok || response.status === 409;
}

async function claim(ymid, telegramId) {
  const url = base() + "/rest/v1/ad_rewards?ymid=eq." + encodeURIComponent(ymid) + "&status=eq.valued&used_at=is.null";
  const response = await fetch(url, {
    method: "PATCH",
    headers: Object.assign(headers(), { Prefer: "return=representation" }),
    body: JSON.stringify({
      used_at: new Date().toISOString(),
      telegram_id: telegramId
    }),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) return false;
  const rows = await response.json();
  return Array.isArray(rows) && rows.length === 1;
}

async function release(ymid) {
  if (!YMID_RE.test(String(ymid || ""))) return;
  await fetch(base() + "/rest/v1/ad_rewards?ymid=eq." + encodeURIComponent(ymid), {
    method: "PATCH",
    headers: Object.assign(headers(), { Prefer: "return=minimal" }),
    body: JSON.stringify({ used_at: null }),
    signal: AbortSignal.timeout(8000)
  }).catch(function () {});
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function claimWithWait(ymid, telegramId) {
  if (!YMID_RE.test(String(ymid || ""))) return false;
  for (var i = 0; i < 8; i++) {
    if (await claim(ymid, telegramId)) return true;
    await sleep(700);
  }
  return false;
}

module.exports = { recordValued, claimWithWait, release, YMID_RE };
