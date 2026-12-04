"use strict";

const { sendJson, guard } = require("../lib/http");

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 410, { error: "Free generation is off. Stars only." });
    return;
  }
  sendJson(res, 410, { error: "Free generation is off. Stars only." });
};
