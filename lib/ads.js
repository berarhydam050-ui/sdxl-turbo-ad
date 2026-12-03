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

async function recordEvent(ymid, status) {
  const inserted = await fetch(base() + "/rest/v1/ad_rewards", {
    method: "POST",
    headers: Object.assign(headers(), { Prefer: "resolution=ignore-duplicates,return=minimal" }),
    body: JSON.stringify({ ymid: ymid, status: status }),
    signal: AbortSignal.timeout(8000)
  });
  if (!(inserted.ok || inserted.status === 409)) return false;
  if (status !== "valued") return true;
  // A non-valued impression can arrive first. Upgrade it once the full view is paid.
  const upgraded = await fetch(
    base() + "/rest/v1/ad_rewards?ymid=eq." + encodeURIComponent(ymid) + "&used_at=is.null&status=neq.valued",
    {
      method: "PATCH",
      headers: Object.assign(headers(), { Prefer: "return=minimal" }),
      body: JSON.stringify({ status: "valued" }),
      signal: AbortSignal.timeout(8000)
    }
  );
  return upgraded.ok;
}

async function recordValued(ymid) {
  return recordEvent(ymid, "valued");
}

async function readReward(ymid) {
  const response = await fetch(
    base() + "/rest/v1/ad_rewards?ymid=eq." + encodeURIComponent(ymid) + "&select=status,used_at",
    { headers: headers(), signal: AbortSignal.timeout(8000) }
  );
  if (!response.ok) return null;
  const rows = await response.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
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
  if (!YMID_RE.test(String(ymid || ""))) return { ok: false, reason: "bad" };
  // Monetag's browser callback can arrive before the server postback.
  // Wait longer (~35s) so slow valued postbacks still unlock generation.
  for (var i = 0; i < 40; i++) {
    if (await claim(ymid, telegramId)) return { ok: true };
    if (i >= 10) {
      const row = await readReward(ymid);
      if (row && row.status === "non_valued") return { ok: false, reason: "incomplete" };
    }
    await sleep(800);
  }
  return { ok: false, reason: "missing" };
}

module.exports = { recordValued, recordEvent, readReward, claimWithWait, release, YMID_RE };
