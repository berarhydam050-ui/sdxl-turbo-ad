"use strict";

var POLYFILL = [
  "try{",
  "var __d=Object.getOwnPropertyDescriptor(Document.prototype,\"currentScript\");",
  "if(__d&&__d.configurable&&__d.get){",
  "var __g=__d.get;",
  "Object.defineProperty(Document.prototype,\"currentScript\",{configurable:true,get:function(){",
  "var c=__g.call(this);",
  "return c||this.querySelector(\"script[data-zone][data-sdk]\")||null;",
  "}});}}catch(e){}",
  "\n"
].join("");

module.exports = async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    res.statusCode = 405;
    res.end("Method not allowed");
    return;
  }
  try {
    var upstream = await fetch("https://libtl.com/sdk.js", {
      headers: {
        Accept: "*/*",
        "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
      },
      redirect: "follow",
      signal: AbortSignal.timeout(8000)
    });
    if (!upstream.ok) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Ad script upstream failed");
      return;
    }
    var code = await upstream.text();
    if (!code || code.length < 10000) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Ad script upstream was empty");
      return;
    }
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") { res.end(); return; }
    res.end(POLYFILL + code);
  } catch (error) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Ad script upstream failed");
  }
};
