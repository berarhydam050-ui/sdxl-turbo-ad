"use strict";

const buckets = new Map();

function memoryAllow(bucket, limit, windowSeconds) {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const row = buckets.get(bucket);
  if (!row || now - row.start >= windowMs) {
    buckets.set(bucket, { start: now, hits: 1 });
    return true;
  }
  row.hits += 1;
  return row.hits <= limit;
}

async function remoteAllow(bucket, limit, windowSeconds) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  try {
    const response = await fetch(url.replace(/\/$/, "") + "/rest/v1/rpc/bump_rate_limit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: key,
        Authorization: "Bearer " + key
      },
      body: JSON.stringify({
        p_bucket: bucket,
        p_limit: limit,
        p_window_seconds: windowSeconds
      }),
      signal: AbortSignal.timeout(4000)
    });
    if (response.status === 404) return null;
    const text = await response.text();
    if (!response.ok) {
      if (/PGRST202|does not exist|404/.test(text)) return null;
      return null;
    }
    return text === "true" || text === "t";
  } catch (error) {
    return null;
  }
}

async function allow(bucket, limit, windowSeconds) {
  if (!memoryAllow(bucket, limit, windowSeconds)) return false;
  const remote = await remoteAllow(bucket, limit, windowSeconds);
  if (remote === null) return true;
  return remote;
}

module.exports = { allow, memoryAllow };
