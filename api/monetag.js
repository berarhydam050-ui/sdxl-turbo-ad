"use strict";

const { sendJson, applySecurityHeaders } = require("../lib/http");

module.exports = async function handler(req, res) {
  applySecurityHeaders(res);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  sendJson(res, 410, { error: "Free generation is off. Stars only." });
};
