'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

require('../lib/env').loadEnv(path.join(__dirname, '..', '.env'));

const catalog = require('../lib/catalog');
const razorpay = require('../lib/razorpay');
const mailer = require('../lib/mailer');
const store = require('../lib/store');
const appMod = require('../server');

const DATA_DIR = path.join(__dirname, '..', 'data');
let backupFiles = {};

function snapshotData() {
  if (!fs.existsSync(DATA_DIR)) return;
  fs.readdirSync(DATA_DIR).forEach(function (f) {
    const full = path.join(DATA_DIR, f);
    if (fs.statSync(full).isFile()) {
      backupFiles[f] = fs.readFileSync(full, 'utf8');
    }
  });
}

function restoreData() {
  if (!fs.existsSync(DATA_DIR)) return;
  fs.readdirSync(DATA_DIR).forEach(function (f) {
    const full = path.join(DATA_DIR, f);
    if (fs.statSync(full).isFile()) {
      if (Object.prototype.hasOwnProperty.call(backupFiles, f)) {
        fs.writeFileSync(full, backupFiles[f], 'utf8');
      } else {
        fs.unlinkSync(full);
      }
    }
  });
}

function httpRequest(port, method, reqPath, body) {
  return new Promise(function (resolve, reject) {
    const payload = body ? JSON.stringify(body) : null;
    const headers = {};
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: port,
      path: reqPath,
      method: method,
      headers: headers
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, text: text, json: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function signCheckout(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(orderId + '|' + paymentId)
    .digest('hex');
}

function run() {
  snapshotData();

  // 1. Catalog tests
  assert.strictEqual(catalog.resolvePricingPlan('starter', 'monthly').amountPaise, 32000);
  assert.strictEqual(catalog.resolvePricingPlan('starter', 'yearly').amountPaise, 320000);
  assert.strictEqual(catalog.resolvePricingPlan('pro', 'monthly').amountPaise, 128000);
  assert.strictEqual(catalog.resolvePricingPlan('pro', 'yearly').amountPaise, 1280000);
  assert.strictEqual(catalog.resolvePricingPlan('business', 'yearly').amountPaise, 12750000);

  assert.strictEqual(catalog.resolveBotPlan('starter').monthlyInr, 499);
  assert.strictEqual(catalog.resolveBotPlan('growth').monthlyInr, 999);
  assert.strictEqual(catalog.resolveBotPlan('business').monthlyInr, 4999);

  assert.strictEqual(catalog.resolveMarketingBudget('₹2,500').amountInr, 2500);
  assert.strictEqual(catalog.resolveMarketingBudget('Discuss a custom budget', 7500).amountInr, 7500);

  // 2. Signature verification tests
  const testSig = signCheckout('order_test123', 'pay_test456');
  assert.strictEqual(razorpay.verifyCheckoutSignature({
    orderId: 'order_test123',
    paymentId: 'pay_test456',
    signature: testSig
  }), true);
  assert.strictEqual(razorpay.verifyCheckoutSignature({
    orderId: 'order_test123',
    paymentId: 'pay_test456',
    signature: '0'.repeat(testSig.length)
  }), false);

  // 3. Stub Razorpay & Mailer network calls for safe local E2E testing
  const origDeliver = mailer.deliverEmail;
  mailer.deliverEmail = function (msg) {
    const rec = {
      id: 'mail_mock_' + Date.now().toString(36),
      to: process.env.ADMIN_EMAIL || 'mock@example.com',
      subject: msg.subject,
      text: msg.text,
      status: 'mock_sent',
      transport: 'mock'
    };
    store.upsertItem('emails-outbox', 'id', rec);
    return Promise.resolve({ sent: true, status: 'mock_sent', transport: 'mock', id: rec.id });
  };
  const createdOrders = {};
  razorpay.createOrder = function (opts) {
    const id = 'order_mock_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    createdOrders[id] = { id: id, amount: opts.amountPaise, currency: opts.currency || 'INR' };
    return Promise.resolve(createdOrders[id]);
  };
  razorpay.fetchPayment = function (paymentId) {
    const parts = paymentId.split('__');
    const orderId = parts[1] || '';
    const ord = createdOrders[orderId];
    return Promise.resolve({
      id: paymentId,
      order_id: orderId,
      amount: ord ? ord.amount : 0,
      status: 'captured',
      email: 'tester@example.com'
    });
  };

  const server = appMod.createAppServer();
  let port = 0;

  return new Promise(function (resolve, reject) {
    server.listen(0, '127.0.0.1', function () {
      port = server.address().port;
      resolve();
    });
    server.on('error', reject);
  }).then(function () {
    // Check health & config (ensure secret is never exposed)
    return httpRequest(port, 'GET', '/api/payment/config');
  }).then(function (res) {
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.json.ok, true);
    assert.strictEqual(res.json.keyId, process.env.RAZORPAY_KEY_ID);
    assert.strictEqual(res.text.indexOf(process.env.RAZORPAY_KEY_SECRET), -1);

    // Connect SSE stream before marketing payment
    return new Promise(function (resolve, reject) {
      let sseBuffer = '';
      let sseEventReceived = false;
      const sseReq = http.get({ hostname: '127.0.0.1', port: port, path: '/api/ads/stream' }, function (sseRes) {
        assert.strictEqual(sseRes.statusCode, 200);
        sseRes.on('data', function (chunk) {
          sseBuffer += chunk.toString('utf8');
          if (!sseEventReceived && sseBuffer.indexOf('event: ad_activated') >= 0) {
            sseEventReceived = true;
            sseReq.abort();
            resolve(sseBuffer);
          }
        });
      });
      sseReq.on('error', function (err) {
        if (!sseEventReceived) reject(err);
      });

      // Run marketing submit -> create-order -> verify
      httpRequest(port, 'POST', '/api/marketing/submit', {
        advertiserBusiness: 'Daily Bakehouse',
        advertiserEmail: 'owner@bakehouse.test',
        advertiserUrl: 'https://bakehouse.test',
        advertiserOffer: '20% off sourdough loaves',
        advertiserCopy: 'Fresh artisan sourdough baked every morning in Surat.',
        advertiserDuration: '14 days',
        advertiserBudget: '₹2,500'
      }).then(function (subRes) {
        assert.strictEqual(subRes.status, 200);
        assert.strictEqual(subRes.json.ok, true);
        assert.strictEqual(subRes.json.amountInr, 2500);
        const emails = store.readJson('emails-outbox', []);
        assert.ok(emails.length > 0 && emails[0].subject.indexOf('Daily Bakehouse') >= 0);

        return httpRequest(port, 'POST', '/api/payment/create-order', {
          category: 'marketing',
          campaignId: subRes.json.campaignId
        });
      }).then(function (ordRes) {
        assert.strictEqual(ordRes.status, 200);
        assert.strictEqual(ordRes.json.amount, 250000);
        const paymentId = 'pay_mock__' + ordRes.json.orderId;
        return httpRequest(port, 'POST', '/api/payment/verify', {
          razorpay_order_id: ordRes.json.orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signCheckout(ordRes.json.orderId, paymentId)
        });
      }).then(function (verRes) {
        assert.strictEqual(verRes.status, 200);
        assert.strictEqual(verRes.json.verified, true);
        assert.strictEqual(verRes.json.activation.ad.business, 'Daily Bakehouse');
      }).catch(reject);
    });
  }).then(function (sseBuffer) {
    assert.ok(sseBuffer.indexOf('Daily Bakehouse') >= 0);
    return httpRequest(port, 'GET', '/api/ads/active');
  }).then(function (adsRes) {
    assert.strictEqual(adsRes.status, 200);
    assert.ok(adsRes.json.ads.some(function (a) { return a.business === 'Daily Bakehouse'; }));

    // Test Pricing Yearly order & verify
    return httpRequest(port, 'POST', '/api/payment/create-order', {
      category: 'pricing',
      planId: 'pro',
      billing: 'yearly',
      customer: { uid: 'u_test', email: 'pro@cleadsy.test', name: 'Pro User' }
    });
  }).then(function (pOrd) {
    assert.strictEqual(pOrd.status, 200);
    assert.strictEqual(pOrd.json.amount, 1280000);
    const pid = 'pay_mock__' + pOrd.json.orderId;
    return httpRequest(port, 'POST', '/api/payment/verify', {
      razorpay_order_id: pOrd.json.orderId,
      razorpay_payment_id: pid,
      razorpay_signature: signCheckout(pOrd.json.orderId, pid)
    });
  }).then(function (pVer) {
    assert.strictEqual(pVer.status, 200);
    assert.strictEqual(pVer.json.activation.planName, 'Pro');
    assert.strictEqual(pVer.json.activation.billing, 'yearly');

    // Test AI Bot (999/month) submit -> order -> verify -> embed.js
    return httpRequest(port, 'POST', '/api/bot/submit', {
      botName: 'Acme Bot',
      businessName: 'Acme Corp',
      websiteUrl: 'https://acme.test',
      email: 'bot@acme.test',
      businessDescription: 'Cloud widgets',
      botInstructions: 'Answer support questions',
      welcomeMessage: 'Hi from Acme!',
      language: 'English',
      allowedDomain: 'acme.test',
      plan: 'growth'
    });
  }).then(function (bSub) {
    assert.strictEqual(bSub.status, 200);
    assert.strictEqual(bSub.json.plan.monthlyInr, 999);
    return httpRequest(port, 'POST', '/api/payment/create-order', {
      category: 'bot',
      botId: bSub.json.botId,
      planId: 'growth'
    });
  }).then(function (bOrd) {
    assert.strictEqual(bOrd.status, 200);
    assert.strictEqual(bOrd.json.amount, 99900);
    const pid = 'pay_mock__' + bOrd.json.orderId;
    return httpRequest(port, 'POST', '/api/payment/verify', {
      razorpay_order_id: bOrd.json.orderId,
      razorpay_payment_id: pid,
      razorpay_signature: signCheckout(bOrd.json.orderId, pid)
    });
  }).then(function (bVer) {
    assert.strictEqual(bVer.status, 200);
    assert.strictEqual(bVer.json.activation.monthlyInr, 999);
    return httpRequest(port, 'GET', '/api/bot/embed.js?id=' + encodeURIComponent(bVer.json.activation.botId));
  }).then(function (embRes) {
    assert.strictEqual(embRes.status, 200);
    assert.ok(embRes.text.indexOf('Acme Bot') >= 0);

    // Check HTML serving
    return Promise.all([
      httpRequest(port, 'GET', '/'),
      httpRequest(port, 'GET', '/chat')
    ]);
  }).then(function (pages) {
    assert.strictEqual(pages[0].status, 200);
    assert.ok(pages[0].text.indexOf('data-plan-checkout="pro"') >= 0);
    assert.strictEqual(pages[1].status, 200);
    assert.ok(pages[1].text.indexOf('ad_activated') >= 0);
    console.log('ALL TESTS PASSED');
  }).then(function () {
    server.close();
    restoreData();
  }, function (err) {
    server.close();
    restoreData();
    console.error('TEST FAILED:', err);
    process.exit(1);
  });
}

run();
