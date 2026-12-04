"use strict";

const { sendJson, guard } = require("../lib/http");

module.exports = async function handler(req, res) {
  if (guard(req, res)) return;
  sendJson(res, 410, { error: "Free generation is off. Stars only." });
};
