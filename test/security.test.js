"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { isAllowedOrigin } = require("../lib/http");
const { jobToken, verifyJobToken } = require("../lib/jobs");
const { cleanPrompt, publicCreationUrl, refImages } = require("../lib/validate");
const { parsePayload } = require("../lib/payments");
const { memoryAllow } = require("../lib/rate-limit");

test("cors allows the app and telegram, rejects other sites", function () {
  assert.equal(isAllowedOrigin("https://sdxl-turbo-ad.vercel.app"), true);
  assert.equal(isAllowedOrigin("https://web.telegram.org"), true);
  assert.equal(isAllowedOrigin("https://evil.example"), false);
  assert.equal(isAllowedOrigin("http://sdxl-turbo-ad.vercel.app"), false);
  assert.equal(isAllowedOrigin("https://sdxl-turbo-ad.vercel.app.evil.com"), false);
});

test("job tokens are bound to the user", function () {
  process.env.TELEGRAM_BOT_TOKEN = "test-bot-token";
  const jobId = "11111111-1111-1111-1111-111111111111";
  const token = jobToken(jobId, 42);
  assert.equal(verifyJobToken(jobId, 42, token), true);
  assert.equal(verifyJobToken(jobId, 43, token), false);
  assert.equal(verifyJobToken(jobId, 42, token.slice(0, -1) + (token.endsWith("a") ? "b" : "a")), false);
});

test("prompts and reference images are rejected when unsafe", function () {
  assert.equal(cleanPrompt("  hello\u0000world  "), "helloworld");
  assert.equal(cleanPrompt(12), "");
  assert.equal(refImages(["javascript:alert(1)"]).error, "Reference images are invalid");
  assert.equal(refImages(["a".repeat(1500001)]).error, "A reference image is too large");
  assert.equal(refImages(["data:image/png;base64,aaaa"]).images[0], "aaaa");
});

test("gallery urls must be this project's public png objects", function () {
  const base = "https://example.supabase.co";
  const good = base + "/storage/v1/object/public/creations/11111111-1111-1111-1111-111111111111.png";
  assert.equal(publicCreationUrl(good, base), good);
  assert.equal(publicCreationUrl("javascript:alert(1)", base), "");
  assert.equal(publicCreationUrl(good + "?x=1", base), "");
  assert.equal(publicCreationUrl("https://evil.test/storage/v1/object/public/creations/11111111-1111-1111-1111-111111111111.png", base), "");
});

test("payment payloads cannot be forged for another user", function () {
  const now = Date.now();
  const own = "stillframe:pack_50:42:" + now;
  assert.equal(parsePayload(own, 42).pack.credits, 50);
  assert.equal(parsePayload(own, 7), null);
  assert.equal(parsePayload("stillframe:pack_50:42:1", 42), null);
  assert.equal(parsePayload("stillframe:pack_50:42:" + (now - 3 * 60 * 60 * 1000), 42), null);
});

test("memory rate limit trips", function () {
  assert.equal(memoryAllow("unit-bucket", 2, 60), true);
  assert.equal(memoryAllow("unit-bucket", 2, 60), true);
  assert.equal(memoryAllow("unit-bucket", 2, 60), false);
});
