'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Load key=value pairs from a .env file without overwriting existing process.env values.
 * @param {string} [envPath]
 */
function loadEnv(envPath) {
  const target = envPath || path.join(__dirname, '..', '.env');
  if (!fs.existsSync(target)) return;
  const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.charAt(0) === '#') continue;
    const eq = raw.indexOf('=');
    if (eq <= 0) continue;
    const key = raw.slice(0, eq).trim();
    let val = raw.slice(eq + 1).trim();
    if ((val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') ||
        (val.charAt(0) === "'" && val.charAt(val.length - 1) === "'")) {
      val = val.slice(1, -1);
    }
    if (typeof process.env[key] === 'undefined') {
      process.env[key] = val;
    }
  }
}

module.exports = { loadEnv: loadEnv };
