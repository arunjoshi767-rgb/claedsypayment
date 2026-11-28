'use strict';

const https = require('https');
const crypto = require('crypto');

function getCredentials() {
  const keyId = process.env.RAZORPAY_KEY_ID || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!keyId || !keySecret) {
    throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET must be configured on the server.');
  }
  return { keyId: keyId, keySecret: keySecret };
}

function razorpayRequest(method, apiPath, payload) {
  return new Promise(function (resolve, reject) {
    let creds;
    try {
      creds = getCredentials();
    } catch (err) {
      return reject(err);
    }
    const auth = new Buffer(creds.keyId + ':' + creds.keySecret).toString('base64');
    const bodyStr = payload ? JSON.stringify(payload) : null;
    const headers = {
      'Authorization': 'Basic ' + auth,
      'Accept': 'application/json'
    };
    if (bodyStr) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = https.request({
      hostname: 'api.razorpay.com',
      port: 443,
      path: '/v1' + apiPath,
      method: method,
      headers: headers,
      timeout: 20000
    }, function (res) {
      let chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : {}; } catch (e) { parsed = { raw: text }; }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed);
        } else {
          const msg = (parsed && parsed.error && parsed.error.description) ||
                      (parsed && parsed.error && parsed.error.reason) ||
                      ('Razorpay API returned HTTP ' + res.statusCode);
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          err.details = parsed;
          reject(err);
        }
      });
    });

    req.on('timeout', function () {
      req.abort();
      reject(new Error('Razorpay API request timed out.'));
    });
    req.on('error', function (err) {
      reject(err);
    });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function createOrder(opts) {
  return razorpayRequest('POST', '/orders', {
    amount: opts.amountPaise,
    currency: opts.currency || 'INR',
    receipt: String(opts.receipt || ('rcpt_' + Date.now())).slice(0, 40),
    notes: opts.notes || {},
    payment_capture: 1
  });
}

function fetchOrder(orderId) {
  return razorpayRequest('GET', '/orders/' + encodeURIComponent(orderId));
}

function fetchPayment(paymentId) {
  return razorpayRequest('GET', '/payments/' + encodeURIComponent(paymentId));
}

function safeHexEqual(aHex, bHex) {
  if (!aHex || !bHex || typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  if (aHex.length !== bHex.length) return false;
  const a = new Buffer(aHex, 'utf8');
  const b = new Buffer(bHex, 'utf8');
  if (typeof crypto.timingSafeEqual === 'function') {
    return crypto.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function verifyCheckoutSignature(params) {
  const creds = getCredentials();
  const orderId = String((params && params.orderId) || '');
  const paymentId = String((params && params.paymentId) || '');
  const signature = String((params && params.signature) || '');
  if (!orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac('sha256', creds.keySecret)
    .update(orderId + '|' + paymentId)
    .digest('hex');
  return safeHexEqual(expected, signature);
}

function verifyWebhookSignature(rawBodyBuffer, signature, webhookSecret) {
  const secret = webhookSecret || process.env.RAZORPAY_WEBHOOK_SECRET || '';
  if (!secret || !signature || !rawBodyBuffer) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBodyBuffer)
    .digest('hex');
  return safeHexEqual(expected, String(signature));
}

module.exports = {
  getCredentials: getCredentials,
  createOrder: createOrder,
  fetchOrder: fetchOrder,
  fetchPayment: fetchPayment,
  verifyCheckoutSignature: verifyCheckoutSignature,
  verifyWebhookSignature: verifyWebhookSignature
};
