'use strict';

require('./env').loadEnv();

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const urlMod = require('url');

const catalog = require('./catalog');
const store = require('./store');
const razorpay = require('./razorpay');
const mailer = require('./mailer');

const PORT = Number(process.env.PORT || 5000);
const sseClients = [];

function setCorsHeaders(req, res) {
  const allowed = (process.env.ALLOWED_ORIGINS || '*').trim();
  const origin = req.headers.origin;
  if (allowed === '*') {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  } else if (origin) {
    const list = allowed.split(',').map(function (s) { return s.trim(); });
    if (list.indexOf(origin) >= 0) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Razorpay-Signature');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}


let firebaseCertCache = null;
let firebaseCertExpiresAt = 0;
let firebaseCertRequest = null;

function getFirebaseSigningCerts() {
  if (firebaseCertCache && Date.now() < firebaseCertExpiresAt) return Promise.resolve(firebaseCertCache);
  if (firebaseCertRequest) return firebaseCertRequest;
  firebaseCertRequest = new Promise(function (resolve, reject) {
    https.get('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com', function (response) {
      const chunks = [];
      response.on('data', function (chunk) { chunks.push(chunk); });
      response.on('end', function () {
        if (response.statusCode !== 200) return reject(new Error('Could not retrieve Firebase signing certificates.'));
        try {
          firebaseCertCache = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const cacheControl = String(response.headers['cache-control'] || '');
          const match = cacheControl.match(/max-age=(\d+)/i);
          firebaseCertExpiresAt = Date.now() + (match ? Number(match[1]) * 1000 : 3600000);
          resolve(firebaseCertCache);
        } catch (err) { reject(err); }
      });
    }).on('error', reject);
  }).then(function (certs) { firebaseCertRequest = null; return certs; }, function (err) { firebaseCertRequest = null; throw err; });
  return firebaseCertRequest;
}

function verifyFirebaseIdToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return Promise.reject(Object.assign(new Error('Please sign in to continue.'), { statusCode: 401 }));
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
  } catch (err) {
    return Promise.reject(Object.assign(new Error('Invalid Firebase sign-in token.'), { statusCode: 401 }));
  }
  const now = Math.floor(Date.now() / 1000);
  if (!header || header.alg !== 'RS256' || !header.kid ||
      !claims || claims.aud !== 'cleadsy' ||
      claims.iss !== 'https://securetoken.google.com/cleadsy' ||
      typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
      !claims.exp || claims.exp <= now || !claims.iat || claims.iat > now + 60) {
    return Promise.reject(Object.assign(new Error('Your sign-in has expired. Please sign in again.'), { statusCode: 401 }));
  }
  return getFirebaseSigningCerts().then(function (certs) {
    const cert = certs[header.kid];
    if (!cert) throw Object.assign(new Error('Unrecognized Firebase sign-in token.'), { statusCode: 401 });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(parts[0] + '.' + parts[1]);
    const signature = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (!verifier.verify(cert, signature)) throw Object.assign(new Error('Invalid Firebase sign-in token.'), { statusCode: 401 });
    return {
      uid: claims.sub,
      email: String(claims.email || '').slice(0, 254),
      name: String(claims.name || '').slice(0, 120),
      phoneNumber: String(claims.phone_number || '').slice(0, 30)
    };
  });
}

function authenticateFirebaseRequest(req) {
  const header = String(req.headers.authorization || '');
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return Promise.reject(Object.assign(new Error('Sign in to your Cleadsy account before paying.'), { statusCode: 401 }));
  return verifyFirebaseIdToken(match[1]);
}

function syncSubscriptionToAccount(activation, order, paymentId) {
  const base = String(process.env.CLEADSY_ENTITLEMENTS_API_URL || '').trim();
  const secret = String(process.env.CLEADSY_INTERNAL_SYNC_SECRET || '').trim();
  if (!base || !secret) return Promise.resolve({ skipped: true });
  const payload = JSON.stringify({ uid: activation.uid, email: activation.email || '', planId: activation.planId, planName: activation.planName, billing: activation.billing, status: 'active', activatedAt: Math.floor(activation.activatedAt / 1000), expiresAt: Math.floor(activation.expiresAt / 1000), orderId: order.orderId, paymentId: paymentId || '' });
  return new Promise(function (resolve, reject) {
    const target = new URL(base);
    const request = https.request({ hostname: target.hostname, port: target.port || 443, path: target.pathname + target.search, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Cleadsy-Internal-Key': secret } }, function (response) {
      const chunks = []; response.on('data', function (chunk) { chunks.push(chunk); });
      response.on('end', function () { const body = Buffer.concat(chunks).toString('utf8'); if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error('Account entitlement sync failed (' + response.statusCode + '): ' + body.slice(0, 300))); resolve({ ok: true }); });
    });
    request.on('error', reject); request.setTimeout(15000, function () { request.destroy(new Error('Account entitlement sync timed out')); }); request.write(payload); request.end();
  });
}

function readBody(req, maxBytes) {
  const limit = maxBytes || 12 * 1024 * 1024;
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let total = 0;
    req.on('data', function (chunk) {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

function readJsonBody(req, maxBytes) {
  return readBody(req, maxBytes).then(function (buf) {
    if (!buf.length) return {};
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch (e) {
      throw Object.assign(new Error('Invalid JSON request body.'), { statusCode: 400 });
    }
  });
}

function broadcastSse(eventName, payload) {
  const msg = 'event: ' + eventName + '\ndata: ' + JSON.stringify(payload) + '\n\n';
  for (let i = sseClients.length - 1; i >= 0; i--) {
    try {
      sseClients[i].write(msg);
    } catch (e) {
      sseClients.splice(i, 1);
    }
  }
}

const heartbeatTimer = setInterval(function () {
  for (let i = sseClients.length - 1; i >= 0; i--) {
    try {
      sseClients[i].write(': heartbeat\n\n');
    } catch (e) {
      sseClients.splice(i, 1);
    }
  }
}, 25000);
if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

function makeId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function sanitizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s.slice(0, 500);
  return 'https://' + s.slice(0, 490);
}

function sanitizeImageDataUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[a-zA-Z0-9+/=]+$/.test(s) && s.length <= 4 * 1024 * 1024) {
    return s;
  }
  return '';
}

function activateOrder(order, paymentObj) {
  if (!order) throw new Error('Order not found.');
  if (order.status === 'paid' && order.activation) {
    return Promise.resolve({ order: order, activation: order.activation, alreadyPaid: true });
  }

  const now = Date.now();
  const paymentId = (paymentObj && paymentObj.id) || order.razorpayPaymentId || '';
  const customerEmail = (paymentObj && paymentObj.email) || (order.customer && order.customer.email) || '';
  let activation = null;
  let title = order.description || 'Cleadsy Payment';

  if (order.category === 'pricing') {
    const days = order.billing === 'yearly' ? 365 : 30;
    const expiresAt = now + days * 86400000;
    const subId = order.customer && order.customer.uid ? ('uid_' + order.customer.uid) : ('sub_' + order.orderId);
    activation = {
      id: subId,
      uid: (order.customer && order.customer.uid) || '',
      email: customerEmail,
      planId: order.planId,
      planName: order.planName,
      billing: order.billing,
      amountInr: order.amountInr,
      status: 'active',
      orderId: order.orderId,
      paymentId: paymentId,
      activatedAt: now,
      expiresAt: expiresAt
    };
    store.upsertItem('subscriptions', 'id', activation);
    title = 'Cleadsy ' + order.planName + ' (' + order.billing + ')';
  } else if (order.category === 'marketing') {
    const campaign = store.findItem('campaigns', 'id', order.campaignId);
    if (!campaign) throw Object.assign(new Error('Campaign record not found.'), { statusCode: 404 });
    const days = catalog.resolveMarketingDurationDays(campaign.duration);
    campaign.status = 'active';
    campaign.orderId = order.orderId;
    campaign.paymentId = paymentId;
    campaign.paidAt = now;
    campaign.activatedAt = now;
    campaign.expiresAt = now + days * 86400000;
    store.upsertItem('campaigns', 'id', campaign);

    const publicAd = {
      id: campaign.id,
      business: campaign.business,
      url: campaign.url,
      offer: campaign.offer,
      copy: campaign.copy,
      duration: campaign.duration,
      budget: campaign.budget,
      imageDataUrl: campaign.imageDataUrl || '',
      bannerDataUrl: campaign.bannerDataUrl || '',
      activatedAt: campaign.activatedAt,
      expiresAt: campaign.expiresAt
    };
    activation = { campaignId: campaign.id, ad: publicAd, expiresAt: campaign.expiresAt };
    title = 'Marketing Ad: ' + campaign.business + ' (' + campaign.budget + ')';

    broadcastSse('ad_activated', publicAd);
    broadcastSse('ads_sync', { ads: store.getActiveAds() });
  } else if (order.category === 'bot') {
    const bot = store.findItem('bots', 'id', order.botId);
    if (!bot) throw Object.assign(new Error('AI Bot setup record not found.'), { statusCode: 404 });
    const expiresAt = now + 30 * 86400000;
    bot.status = 'active';
    bot.planId = order.planId;
    bot.planName = order.planName;
    bot.monthlyInr = order.amountInr;
    bot.orderId = order.orderId;
    bot.paymentId = paymentId;
    bot.activatedAt = now;
    bot.expiresAt = expiresAt;
    store.upsertItem('bots', 'id', bot);

    activation = {
      botId: bot.id,
      botName: bot.botName,
      planId: bot.planId,
      planName: bot.planName,
      monthlyInr: bot.monthlyInr,
      allowedDomain: bot.allowedDomain,
      status: 'active',
      expiresAt: expiresAt
    };
    title = 'AI Bot (' + order.planName + ' ₹' + order.amountInr + '/mo): ' + bot.botName;
  }

  order.status = 'paid';
  order.razorpayPaymentId = paymentId;
  order.paidAt = now;
  order.activation = activation;
  store.upsertItem('orders', 'orderId', order);

  const syncPromise = order.category === 'pricing' ? syncSubscriptionToAccount(activation, order, paymentId) : Promise.resolve(null);
  return syncPromise.then(function (syncResult) {
    return mailer.sendPaymentConfirmationEmail({
    category: order.category,
    title: title,
    amountInr: order.amountInr,
    orderId: order.orderId,
    paymentId: paymentId,
    customerEmail: customerEmail
    }).catch(function () { return null; }).then(function (mailResult) {
      return { order: order, activation: activation, emailDelivery: mailResult, entitlementSync: syncResult, alreadyPaid: false };
    });
  });
}

function handleMarketingSubmit(req, res) {
  readJsonBody(req).then(function (body) {
    const business = String(body.advertiserBusiness || body.business || '').trim().slice(0, 120);
    const email = String(body.advertiserEmail || body.email || '').trim().slice(0, 254);
    const url = sanitizeUrl(body.advertiserUrl || body.url || '');
    const offer = String(body.advertiserOffer || body.offer || '').trim().slice(0, 500);
    const copy = String(body.advertiserCopy || body.copy || '').trim().slice(0, 260);
    const duration = String(body.advertiserDuration || body.duration || '').trim();
    const budgetRaw = String(body.advertiserBudget || body.budget || '').trim();
    const customAmount = body.customAmountInr;

    if (!business || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !offer || !copy || !duration || !budgetRaw) {
      return sendJson(res, 400, { ok: false, error: 'Please fill in all required marketing campaign fields.' });
    }

    const resolvedBudget = catalog.resolveMarketingBudget(budgetRaw, customAmount);
    const isCustomQuoteOnly = /custom/i.test(budgetRaw) && !resolvedBudget;

    const campaign = {
      id: makeId('cmp'),
      business: business,
      email: email,
      url: url,
      offer: offer,
      copy: copy,
      duration: duration,
      budget: resolvedBudget ? resolvedBudget.budgetLabel : budgetRaw,
      amountInr: resolvedBudget ? resolvedBudget.amountInr : 0,
      amountPaise: resolvedBudget ? resolvedBudget.amountPaise : 0,
      isCustomQuoteOnly: isCustomQuoteOnly,
      imageName: String(body.imageName || '').slice(0, 120),
      bannerName: String(body.bannerName || '').slice(0, 120),
      imageDataUrl: sanitizeImageDataUrl(body.imageDataUrl),
      bannerDataUrl: sanitizeImageDataUrl(body.bannerDataUrl),
      status: isCustomQuoteOnly ? 'quote_requested' : 'pending_payment',
      createdAt: new Date().toISOString()
    };

    store.upsertItem('campaigns', 'id', campaign);

    const emailPromise = body.skipEmail
      ? Promise.resolve({ sent: true, status: 'handled_by_frontend_formsubmit', transport: 'formsubmit-frontend' })
      : mailer.sendMarketingSubmissionEmail(campaign);

    return emailPromise.then(function (emailResult) {
      sendJson(res, 200, {
        ok: true,
        campaignId: campaign.id,
        status: campaign.status,
        budget: campaign.budget,
        amountInr: campaign.amountInr,
        isCustomQuoteOnly: isCustomQuoteOnly,
        emailDelivery: emailResult
      });
    });
  }).catch(function (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Could not submit marketing campaign.' });
  });
}

function handleBotSubmit(req, res) {
  readJsonBody(req).then(function (body) {
    const botName = String(body.botName || '').trim().slice(0, 60);
    const businessName = String(body.businessName || '').trim().slice(0, 100);
    const websiteUrl = sanitizeUrl(body.websiteUrl || '');
    const email = String(body.email || '').trim().slice(0, 254);
    const businessDescription = String(body.businessDescription || '').trim().slice(0, 2000);
    const botInstructions = String(body.botInstructions || '').trim().slice(0, 2000);
    const welcomeMessage = String(body.welcomeMessage || 'Hi! How can I help you today?').trim().slice(0, 180);
    const language = String(body.language || 'English').trim().slice(0, 40);
    const knowledgeUrls = String(body.knowledgeUrls || '').trim().slice(0, 3000);
    const knowledgeText = String(body.knowledgeText || '').trim().slice(0, 5000);
    const brandColor = /^#[0-9a-fA-F]{6}$/.test(String(body.brandColor || '')) ? body.brandColor : '#0E7C66';
    const allowedDomain = String(body.allowedDomain || '').trim().slice(0, 200);
    const plan = catalog.resolveBotPlan(body.plan || body.botPlan || 'starter');

    if (!botName || !businessName || !websiteUrl || !email || !businessDescription || !botInstructions || !allowedDomain) {
      return sendJson(res, 400, { ok: false, error: 'Please fill in all required AI bot setup fields.' });
    }
    if (!plan) {
      return sendJson(res, 400, { ok: false, error: 'Invalid AI bot plan selected.' });
    }

    const bot = {
      id: makeId('bot'),
      botName: botName,
      businessName: businessName,
      websiteUrl: websiteUrl,
      email: email,
      businessDescription: businessDescription,
      botInstructions: botInstructions,
      welcomeMessage: welcomeMessage,
      language: language,
      knowledgeUrls: knowledgeUrls,
      knowledgeText: knowledgeText,
      brandColor: brandColor,
      allowedDomain: allowedDomain,
      planId: plan.planId,
      planName: plan.planName,
      monthlyInr: plan.monthlyInr,
      status: 'pending_payment',
      createdAt: new Date().toISOString()
    };

    store.upsertItem('bots', 'id', bot);
    sendJson(res, 200, { ok: true, botId: bot.id, plan: plan });
  }).catch(function (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Could not save bot details.' });
  });
}

function handleCreateOrder(req, res, authUser) {
  readJsonBody(req).then(function (body) {
    const category = String(body.category || '').toLowerCase().trim();
    const customer = body.customer && typeof body.customer === 'object' ? {
      uid: String(body.customer.uid || '').slice(0, 128),
      name: String(body.customer.name || '').slice(0, 120),
      email: String(body.customer.email || '').slice(0, 254),
      contact: String(body.customer.contact || '').slice(0, 30)
    } : {};
    customer.uid = authUser.uid;
    if (authUser.email) customer.email = authUser.email;
    if (!customer.name && authUser.name) customer.name = authUser.name;
    if (!customer.contact && authUser.phoneNumber) customer.contact = authUser.phoneNumber;

    let amountInr = 0;
    let amountPaise = 0;
    let description = '';
    let notes = { category: category };
    const extraOrderFields = {};

    if (category === 'pricing') {
      const resolved = catalog.resolvePricingPlan(body.planId, body.billing);
      if (!resolved) return sendJson(res, 400, { ok: false, error: 'Invalid pricing plan or billing cycle.' });
      amountInr = resolved.amountInr;
      amountPaise = resolved.amountPaise;
      description = 'Cleadsy ' + resolved.planName + ' Plan (' + resolved.billing + ')';
      notes.planId = resolved.planId;
      notes.billing = resolved.billing;
      extraOrderFields.planId = resolved.planId;
      extraOrderFields.planName = resolved.planName;
      extraOrderFields.billing = resolved.billing;
    } else if (category === 'marketing') {
      const campaign = store.findItem('campaigns', 'id', String(body.campaignId || ''));
      if (!campaign) return sendJson(res, 404, { ok: false, error: 'Campaign not found. Please submit the campaign form first.' });
      if (!campaign.amountPaise || campaign.amountPaise < 100) {
        return sendJson(res, 400, { ok: false, error: 'This campaign uses a custom quote or invalid budget amount.' });
      }
      amountInr = campaign.amountInr;
      amountPaise = campaign.amountPaise;
      description = 'Cleadsy Ad Campaign: ' + campaign.business + ' (' + campaign.duration + ')';
      notes.campaignId = campaign.id;
      notes.business = campaign.business;
      extraOrderFields.campaignId = campaign.id;
      if (!customer.email) customer.email = campaign.email;
      if (!customer.name) customer.name = campaign.business;
    } else if (category === 'bot') {
      const bot = store.findItem('bots', 'id', String(body.botId || ''));
      if (!bot) return sendJson(res, 404, { ok: false, error: 'AI bot configuration not found. Please complete Step 1 first.' });
      const resolvedBot = catalog.resolveBotPlan(body.planId || bot.planId);
      if (!resolvedBot) return sendJson(res, 400, { ok: false, error: 'Invalid AI bot plan selected.' });
      amountInr = resolvedBot.monthlyInr;
      amountPaise = resolvedBot.amountPaise;
      description = 'Cleadsy AI Bot (' + resolvedBot.planName + ' - ₹' + resolvedBot.monthlyInr + '/mo)';
      notes.botId = bot.id;
      notes.planId = resolvedBot.planId;
      extraOrderFields.botId = bot.id;
      extraOrderFields.planId = resolvedBot.planId;
      extraOrderFields.planName = resolvedBot.planName;
      if (!customer.email) customer.email = bot.email;
      if (!customer.name) customer.name = bot.businessName;
    } else {
      return sendJson(res, 400, { ok: false, error: 'Unsupported payment category.' });
    }

    const receipt = makeId('rcpt').slice(0, 40);
    return razorpay.createOrder({
      amountPaise: amountPaise,
      currency: 'INR',
      receipt: receipt,
      notes: notes
    }).then(function (rzpOrder) {
      const creds = razorpay.getCredentials();
      const orderRecord = Object.assign({
        orderId: rzpOrder.id,
        receipt: receipt,
        category: category,
        amountInr: amountInr,
        amountPaise: rzpOrder.amount,
        currency: rzpOrder.currency || 'INR',
        description: description,
        customer: customer,
        status: 'created',
        createdAt: Date.now()
      }, extraOrderFields);

      store.upsertItem('orders', 'orderId', orderRecord);

      sendJson(res, 200, {
        ok: true,
        keyId: creds.keyId,
        orderId: rzpOrder.id,
        amount: rzpOrder.amount,
        amountInr: amountInr,
        currency: rzpOrder.currency || 'INR',
        description: description,
        prefill: {
          name: customer.name || '',
          email: customer.email || '',
          contact: customer.contact || ''
        },
        notes: notes
      });
    });
  }).catch(function (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Could not create Razorpay order.' });
  });
}

function handleVerifyPayment(req, res, authUser) {
  readJsonBody(req).then(function (body) {
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();

    if (!orderId || !paymentId || !signature) {
      return sendJson(res, 400, { ok: false, error: 'Missing Razorpay verification parameters.' });
    }

    const sigValid = razorpay.verifyCheckoutSignature({
      orderId: orderId,
      paymentId: paymentId,
      signature: signature
    });
    if (!sigValid) {
      return sendJson(res, 400, { ok: false, error: 'Invalid Razorpay payment signature.' });
    }

    const order = store.findItem('orders', 'orderId', orderId);
    if (!order) {
      return sendJson(res, 404, { ok: false, error: 'Order record not found on server.' });
    }
    if (!order.customer || order.customer.uid !== authUser.uid) {
      return sendJson(res, 403, { ok: false, error: 'This payment order does not belong to your signed-in account.' });
    }

    return razorpay.fetchPayment(paymentId).then(function (paymentObj) {
      if (!paymentObj || (paymentObj.status !== 'captured' && paymentObj.status !== 'authorized')) {
        return sendJson(res, 400, { ok: false, error: 'Payment is not captured/authorized (status: ' + (paymentObj && paymentObj.status) + ').' });
      }
      if (paymentObj.order_id && paymentObj.order_id !== orderId) {
        return sendJson(res, 400, { ok: false, error: 'Payment order mismatch.' });
      }
      if (Number(paymentObj.amount) !== Number(order.amountPaise)) {
        return sendJson(res, 400, { ok: false, error: 'Payment amount mismatch.' });
      }

      return activateOrder(order, paymentObj).then(function (result) {
        sendJson(res, 200, {
          ok: true,
          verified: true,
          orderId: orderId,
          paymentId: paymentId,
          category: order.category,
          amountInr: order.amountInr,
          activation: result.activation,
          emailDelivery: result.emailDelivery || null
        });
      });
    });
  }).catch(function (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Payment verification failed.' });
  });
}

function handleWebhook(req, res) {
  readBody(req).then(function (rawBuf) {
    const signature = req.headers['x-razorpay-signature'] || '';
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET || '';
    if (!secret) {
      return sendJson(res, 503, { ok: false, error: 'RAZORPAY_WEBHOOK_SECRET is not configured.' });
    }
    if (!razorpay.verifyWebhookSignature(rawBuf, signature, secret)) {
      return sendJson(res, 400, { ok: false, error: 'Invalid webhook signature.' });
    }

    let event = null;
    try { event = JSON.parse(rawBuf.toString('utf8')); } catch (e) {
      return sendJson(res, 400, { ok: false, error: 'Invalid JSON payload.' });
    }

    const evtName = event && event.event;
    const payEntity = event && event.payload && event.payload.payment && event.payload.payment.entity;
    const ordEntity = event && event.payload && event.payload.order && event.payload.order.entity;
    const orderId = (payEntity && payEntity.order_id) || (ordEntity && ordEntity.id) || '';

    if ((evtName === 'payment.captured' || evtName === 'order.paid') && orderId) {
      const order = store.findItem('orders', 'orderId', orderId);
      if (order) {
        return activateOrder(order, payEntity).then(function () {
          sendJson(res, 200, { ok: true, handled: evtName });
        });
      }
    } else if (evtName === 'payment.failed' && orderId) {
      const order = store.findItem('orders', 'orderId', orderId);
      if (order && order.status !== 'paid') {
        order.status = 'failed';
        order.failedAt = Date.now();
        store.upsertItem('orders', 'orderId', order);
      }
    }

    sendJson(res, 200, { ok: true, received: evtName || 'unknown' });
  }).catch(function (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Webhook error.' });
  });
}

function handleBotEmbedJs(req, res, query) {
  const bot = store.findItem('bots', 'id', String(query.id || ''));
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  if (!bot || bot.status !== 'active') {
    res.end('console.warn("Cleadsy Bot: Bot is inactive or not found.");');
    return;
  }
  const cfg = JSON.stringify({
    id: bot.id,
    name: bot.botName,
    businessName: bot.businessName,
    welcomeMessage: bot.welcomeMessage,
    brandColor: bot.brandColor,
    language: bot.language,
    plan: bot.planName
  });
  res.end(
    '(function(){var cfg=' + cfg + ';' +
    'if(window.__cleadsyBotLoaded)return;window.__cleadsyBotLoaded=true;' +
    'var b=document.createElement("button");b.type="button";b.textContent=cfg.name;' +
    'b.style.cssText="position:fixed;right:20px;bottom:20px;z-index:99999;padding:12px 18px;border:0;border-radius:999px;color:#fff;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.22);background:"+cfg.brandColor;' +
    'var box=document.createElement("div");box.style.cssText="position:fixed;right:20px;bottom:76px;width:320px;max-width:calc(100vw - 40px);background:#fff;color:#13201B;border:1px solid #d9dfda;border-radius:16px;padding:16px;box-shadow:0 16px 40px rgba(0,0,0,.18);z-index:99999;display:none;font:14px/1.5 system-ui,sans-serif";' +
    'var h=document.createElement("div");h.style.cssText="font-weight:700;margin-bottom:6px";h.textContent=cfg.name+" ("+cfg.businessName+")";' +
    'var p=document.createElement("p");p.style.cssText="margin:0;color:#5B6B64";p.textContent=cfg.welcomeMessage;' +
    'box.appendChild(h);box.appendChild(p);b.addEventListener("click",function(){box.style.display=box.style.display==="none"?"block":"none";});' +
    'document.body.appendChild(box);document.body.appendChild(b);})();'
  );
}

function serveHtmlFile(res, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('File not found.');
    return;
  }
  fs.readFile(filePath, function (err, data) {
    if (err) {
      res.statusCode = 500;
      res.end('Error reading HTML file.');
      return;
    }
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(data);
  });
}

function createAppServer() {
  return http.createServer(function (req, res) {
    setCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const parsed = urlMod.parse(req.url || '/', true);
    const pathname = decodeURIComponent(parsed.pathname || '/');

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'cleadsy-payment-backend',
        razorpayConfigured: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
        adminEmailConfigured: !!(process.env.ADMIN_EMAIL || '').trim(),
        activeAdsCount: store.getActiveAds().length
      });
    }

    if (req.method === 'GET' && pathname === '/api/payment/config') {
      return sendJson(res, 200, {
        ok: true,
        keyId: process.env.RAZORPAY_KEY_ID || '',
        plans: catalog.PRICING_PLANS,
        botPlans: catalog.BOT_PLANS,
        marketingBudgets: catalog.MARKETING_BUDGETS,
        adminEmailConfigured: !!(process.env.ADMIN_EMAIL || '').trim()
      });
    }

    if (req.method === 'POST' && pathname === '/api/marketing/submit') {
      return handleMarketingSubmit(req, res);
    }

    if (req.method === 'POST' && pathname === '/api/bot/submit') {
      return handleBotSubmit(req, res);
    }

    if (req.method === 'POST' && pathname === '/api/payment/create-order') {
      return authenticateFirebaseRequest(req).then(function (user) {
        return handleCreateOrder(req, res, user);
      }).catch(function (err) {
        if (!res.writableEnded) sendJson(res, err.statusCode || 401, { ok: false, error: err.message || 'Authentication required.' });
      });
    }

    if (req.method === 'POST' && pathname === '/api/payment/verify') {
      return authenticateFirebaseRequest(req).then(function (user) {
        return handleVerifyPayment(req, res, user);
      }).catch(function (err) {
        if (!res.writableEnded) sendJson(res, err.statusCode || 401, { ok: false, error: err.message || 'Authentication required.' });
      });
    }

    if (req.method === 'POST' && pathname === '/api/payment/webhook') {
      return handleWebhook(req, res);
    }

    if (req.method === 'GET' && pathname === '/api/ads/active') {
      return sendJson(res, 200, { ok: true, ads: store.getActiveAds() });
    }

    if (req.method === 'GET' && pathname === '/api/ads/stream') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.write('event: ads_sync\ndata: ' + JSON.stringify({ ads: store.getActiveAds() }) + '\n\n');
      sseClients.push(res);
      req.on('close', function () {
        const idx = sseClients.indexOf(res);
        if (idx >= 0) sseClients.splice(idx, 1);
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/subscriptions/status') {
      return authenticateFirebaseRequest(req).then(function (user) {
        const subs = store.readJson('subscriptions', []);
        const now = Date.now();
        let match = null;
        for (let i = 0; i < subs.length; i++) {
          const sub = subs[i];
          if (!sub || sub.uid !== user.uid || sub.status !== 'active' || (sub.expiresAt && sub.expiresAt < now)) continue;
          match = sub;
          break;
        }
        return sendJson(res, 200, { ok: true, subscription: match });
      }).catch(function (err) {
        if (!res.writableEnded) sendJson(res, err.statusCode || 401, { ok: false, error: err.message || 'Authentication required.' });
      });
    }

    if (req.method === 'GET' && pathname === '/api/bot/embed.js') {
      return handleBotEmbedJs(req, res, parsed.query);
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return serveHtmlFile(res, process.env.INDEX_HTML_PATH || path.join(__dirname, 'public', 'index.html'));
    }

    if (req.method === 'GET' && (pathname === '/chat' || pathname === '/vela-studio (1).html' || pathname === '/cleadsy-chat-updated.html' || pathname === '/cleadsy-chat-updated (6).html')) {
      return serveHtmlFile(res, process.env.CHAT_HTML_PATH || path.join(__dirname, 'public', 'chat.html'));
    }

    sendJson(res, 404, { ok: false, error: 'Route not found.' });
  });
}

if (require.main === module) {
  const server = createAppServer();
  server.listen(PORT, '0.0.0.0', function () {
    console.log('Cleadsy Payment Backend listening on port ' + PORT);
  });
}

module.exports = {
  createAppServer: createAppServer,
  activateOrder: activateOrder
};
