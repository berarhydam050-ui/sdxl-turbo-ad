"use strict";

function sendJson(res, status, payload) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.status(status).send(JSON.stringify(payload));
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  const endpoint = process.env.MODAL_ENDPOINT_URL;
  const proxyKey = process.env.MODAL_TOKEN_ID;
  const proxySecret = process.env.MODAL_TOKEN_SECRET;

  if (!endpoint || !proxyKey || !proxySecret) {
    sendJson(res, 500, { error: "Server is missing configuration" });
    return;
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 300) {
    sendJson(res, 400, { error: "Prompt must be 1 to 300 characters" });
    return;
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
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(60000) // Increased to 60 seconds for cold boots
    });
  } catch (error) {
    sendJson(res, 502, { error: "Could not join the line" });
    return;
  }

  const payload = await upstream.json().catch(() => ({ error: "Generation failed" }));
  sendJson(res, upstream.ok ? 200 : upstream.status, payload);
};
