"use strict";

module.exports = async function handler(req, res) {
  res.statusCode = 410;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end("Free generation is off. Stars only.");
};
