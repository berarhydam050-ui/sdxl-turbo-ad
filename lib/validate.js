"use strict";

const STYLES = new Set(["none", "photo", "anime", "cyberpunk", "3d", "fantasy", "cinematic"]);
const RATIOS = new Set(["1:1", "9:16", "16:9"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REF_IMAGES = 10;
const MAX_REF_CHARS = 1500000;

function cleanPrompt(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
}

function publicCreationUrl(url, supabaseUrl) {
  if (typeof url !== "string" || !supabaseUrl) return "";
  let parsed;
  let base;
  try {
    parsed = new URL(url.trim());
    base = new URL(supabaseUrl);
  } catch (error) {
    return "";
  }
  if (parsed.protocol !== "https:" || parsed.host !== base.host) return "";
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  if (!/^\/storage\/v1\/object\/public\/creations\/[0-9a-f-]{36}\.png$/i.test(parsed.pathname)) return "";
  const id = parsed.pathname.slice(parsed.pathname.lastIndexOf("/") + 1, -4);
  if (!UUID_RE.test(id)) return "";
  return base.origin + parsed.pathname;
}

function parseBody(req) {
  let body = req && req.body;
  if (typeof body === "string") {
    if (body.length > 20000000) return {};
    try { body = JSON.parse(body); } catch (error) { return {}; }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  return body;
}

function refImages(raw) {
  if (raw == null) return { images: null };
  if (!Array.isArray(raw)) return { error: "Reference images are invalid" };
  if (raw.length > MAX_REF_IMAGES) return { error: "Too many reference images" };
  const images = [];
  for (const item of raw) {
    if (typeof item !== "string") return { error: "Reference images are invalid" };
    const value = item.trim();
    if (!value) continue;
    if (value.length > MAX_REF_CHARS) return { error: "A reference image is too large" };
    const data = /^data:image\/(?:png|jpeg|jpg|webp);base64,([a-z0-9+/=\s]+)$/i.exec(value);
    const rawB64 = data ? data[1] : value;
    if (!/^[a-z0-9+/=\s]+$/i.test(rawB64)) return { error: "Reference images are invalid" };
    images.push(rawB64.replace(/\s/g, ""));
  }
  return { images: images.length ? images : null };
}

module.exports = {
  STYLES,
  RATIOS,
  UUID_RE,
  cleanPrompt,
  publicCreationUrl,
  parseBody,
  refImages
};
