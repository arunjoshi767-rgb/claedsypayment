'use strict';

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR);
  }
}

function filePath(name) {
  ensureDir();
  return path.join(DATA_DIR, name + '.json');
}

function readJson(name, fallback) {
  const fp = filePath(name);
  if (!fs.existsSync(fp)) return fallback;
  try {
    const raw = fs.readFileSync(fp, 'utf8');
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeJson(name, data) {
  const fp = filePath(name);
  const tmp = fp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}

function upsertItem(name, keyField, item) {
  const list = readJson(name, []);
  const idx = list.findIndex(function (x) { return x && x[keyField] === item[keyField]; });
  if (idx >= 0) list[idx] = item;
  else list.unshift(item);
  writeJson(name, list);
  return item;
}

function findItem(name, keyField, keyValue) {
  const list = readJson(name, []);
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i][keyField] === keyValue) return list[i];
  }
  return null;
}

function getActiveAds() {
  const now = Date.now();
  const list = readJson('campaigns', []);
  return list.filter(function (c) {
    if (!c || c.status !== 'active') return false;
    if (c.expiresAt && c.expiresAt < now) return false;
    return true;
  }).map(function (c) {
    return {
      id: c.id,
      business: c.business,
      url: c.url,
      offer: c.offer,
      copy: c.copy,
      duration: c.duration,
      budget: c.budget,
      imageDataUrl: c.imageDataUrl || '',
      bannerDataUrl: c.bannerDataUrl || '',
      activatedAt: c.activatedAt,
      expiresAt: c.expiresAt
    };
  });
}

module.exports = {
  readJson: readJson,
  writeJson: writeJson,
  upsertItem: upsertItem,
  findItem: findItem,
  getActiveAds: getActiveAds
};
