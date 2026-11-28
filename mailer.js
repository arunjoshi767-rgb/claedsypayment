'use strict';

const https = require('https');
const net = require('net');
const tls = require('tls');
const store = require('./store');

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function extractEmail(address) {
  const m = /<([^>]+)>/.exec(String(address || ''));
  return (m ? m[1] : String(address || '')).trim();
}

function sendViaResend(msg) {
  return new Promise(function (resolve, reject) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return reject(new Error('RESEND_API_KEY not set'));
    const body = JSON.stringify({
      from: msg.from,
      to: [msg.to],
      reply_to: msg.replyTo || undefined,
      subject: msg.subject,
      html: msg.html,
      text: msg.text
    });
    const req = https.request({
      hostname: 'api.resend.com',
      port: 443,
      path: '/emails',
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 15000
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ transport: 'resend', response: text });
        } else {
          reject(new Error('Resend HTTP ' + res.statusCode + ': ' + text));
        }
      });
    });
    req.on('timeout', function () { req.abort(); reject(new Error('Resend timeout')); });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function sendViaSmtp(msg) {
  return new Promise(function (resolve, reject) {
    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT || 465);
    const secure = String(process.env.SMTP_SECURE || (port === 465 ? 'true' : 'false')).toLowerCase() === 'true';
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;

    if (!host || !user || !pass) {
      return reject(new Error('SMTP credentials not configured'));
    }

    let socket = null;
    let settled = false;
    function done(err, info) {
      if (settled) return;
      settled = true;
      try { if (socket) socket.destroy(); } catch (e) {}
      if (err) reject(err); else resolve(info);
    }

    function connectSocket() {
      if (secure) {
        return tls.connect({ host: host, port: port, servername: host }, onConnect);
      }
      return net.connect({ host: host, port: port }, onConnect);
    }

    function readResponse(sock) {
      return new Promise(function (res, rej) {
        let buf = '';
        function onData(chunk) {
          buf += chunk.toString('utf8');
          const lines = buf.split(/\r?\n/);
          for (let i = 0; i < lines.length - 1; i++) {
            const line = lines[i];
            if (/^\d{3} /.test(line)) {
              cleanup();
              const code = Number(line.slice(0, 3));
              if (code >= 400) rej(new Error('SMTP error ' + line));
              else res(buf);
              return;
            }
          }
        }
        function onErr(e) { cleanup(); rej(e); }
        function cleanup() {
          sock.removeListener('data', onData);
          sock.removeListener('error', onErr);
        }
        sock.on('data', onData);
        sock.on('error', onErr);
      });
    }

    function cmd(sock, line) {
      const p = readResponse(sock);
      if (line != null) sock.write(line + '\r\n');
      return p;
    }

    function runSession(sock, alreadyGreeted) {
      let chain = alreadyGreeted ? Promise.resolve() : readResponse(sock);
      return chain
        .then(function () { return cmd(sock, 'EHLO cleadsy.local'); })
        .then(function () {
          if (!secure && port === 587) {
            return cmd(sock, 'STARTTLS').then(function () {
              return new Promise(function (res, rej) {
                const tlsSock = tls.connect({ socket: sock, servername: host }, function () {
                  socket = tlsSock;
                  res(tlsSock);
                });
                tlsSock.on('error', rej);
              });
            }).then(function (tlsSock) {
              return cmd(tlsSock, 'EHLO cleadsy.local').then(function () { return tlsSock; });
            });
          }
          return sock;
        })
        .then(function (activeSock) {
          return cmd(activeSock, 'AUTH LOGIN')
            .then(function () { return cmd(activeSock, new Buffer(user, 'utf8').toString('base64')); })
            .then(function () { return cmd(activeSock, new Buffer(pass, 'utf8').toString('base64')); })
            .then(function () { return cmd(activeSock, 'MAIL FROM:<' + extractEmail(msg.from || user) + '>'); })
            .then(function () { return cmd(activeSock, 'RCPT TO:<' + extractEmail(msg.to) + '>'); })
            .then(function () { return cmd(activeSock, 'DATA'); })
            .then(function () {
              const boundary = 'cleadsy_' + Date.now().toString(36);
              const headers = [
                'From: ' + (msg.from || user),
                'To: ' + msg.to,
                msg.replyTo ? ('Reply-To: ' + msg.replyTo) : null,
                'Subject: =?UTF-8?B?' + new Buffer(msg.subject, 'utf8').toString('base64') + '?=',
                'MIME-Version: 1.0',
                'Content-Type: multipart/alternative; boundary="' + boundary + '"',
                '',
                '--' + boundary,
                'Content-Type: text/plain; charset=UTF-8',
                'Content-Transfer-Encoding: base64',
                '',
                new Buffer(msg.text || '', 'utf8').toString('base64'),
                '',
                '--' + boundary,
                'Content-Type: text/html; charset=UTF-8',
                'Content-Transfer-Encoding: base64',
                '',
                new Buffer(msg.html || '', 'utf8').toString('base64'),
                '',
                '--' + boundary + '--',
                '.'
              ].filter(function (l) { return l !== null; }).join('\r\n');
              return cmd(activeSock, headers);
            })
            .then(function () { return cmd(activeSock, 'QUIT'); });
        });
    }

    function onConnect() {
      runSession(socket, false)
        .then(function () { done(null, { transport: 'smtp' }); })
        .catch(function (err) { done(err); });
    }

    socket = connectSocket();
    socket.setTimeout(15000, function () { done(new Error('SMTP connection timed out')); });
    socket.on('error', function (err) { done(err); });
  });
}

function sendViaFormSubmit(msg) {
  return new Promise(function (resolve, reject) {
    const to = extractEmail(msg.to);
    if (!to) return reject(new Error('ADMIN_EMAIL not set'));
    const payload = JSON.stringify({
      _subject: msg.subject,
      _template: 'table',
      _captcha: 'false',
      email: msg.replyTo || to,
      message: msg.text
    });
    const req = https.request({
      hostname: 'formsubmit.co',
      port: 443,
      path: '/ajax/' + encodeURIComponent(to),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': 'https://www.cleadsy.com',
        'Referer': 'https://www.cleadsy.com/',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 12000
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ transport: 'formsubmit', response: text });
        } else {
          reject(new Error('FormSubmit HTTP ' + res.statusCode + ': ' + text.slice(0, 200)));
        }
      });
    });
    req.on('timeout', function () { req.abort(); reject(new Error('FormSubmit timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function deliverEmail(msg) {
  const adminEmail = (process.env.ADMIN_EMAIL || '').trim();
  const to = msg.to || adminEmail;
  const from = msg.from || process.env.EMAIL_FROM || process.env.SMTP_USER || 'Cleadsy <noreply@cleadsy.com>';
  const fullMsg = Object.assign({}, msg, { to: to, from: from });

  const record = {
    id: 'mail_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    to: to || '(ADMIN_EMAIL not set)',
    replyTo: fullMsg.replyTo || '',
    subject: fullMsg.subject,
    text: fullMsg.text,
    createdAt: new Date().toISOString(),
    status: 'pending',
    transport: 'none',
    error: ''
  };

  if (!to) {
    record.status = 'stored_no_admin_email';
    record.error = 'Set ADMIN_EMAIL in .env to receive emails.';
    store.upsertItem('emails-outbox', 'id', record);
    return Promise.resolve({ sent: false, status: record.status, message: record.error, id: record.id });
  }

  let attempt;
  if (process.env.RESEND_API_KEY) {
    attempt = sendViaResend(fullMsg);
  } else if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    attempt = sendViaSmtp(fullMsg);
  } else {
    attempt = sendViaFormSubmit(fullMsg);
  }

  return attempt.then(function (info) {
    record.status = 'sent';
    record.transport = info.transport;
    store.upsertItem('emails-outbox', 'id', record);
    return { sent: true, status: 'sent', transport: info.transport, id: record.id };
  }).catch(function (err) {
    record.status = 'failed_stored_locally';
    record.error = err && err.message ? err.message : String(err);
    store.upsertItem('emails-outbox', 'id', record);
    return { sent: false, status: record.status, message: record.error, id: record.id };
  });
}

function sendMarketingSubmissionEmail(campaign) {
  const subject = '[Cleadsy Marketing] New Ad Submission: ' + campaign.business + ' (' + campaign.budget + ')';
  const text = [
    'New Cleadsy Marketing Campaign Submitted (Pending Payment)',
    '------------------------------------------------------------',
    'Campaign ID: ' + campaign.id,
    'Business / Shop: ' + campaign.business,
    'Advertiser Email: ' + campaign.email,
    'Website / Shop URL: ' + (campaign.url || 'Not provided'),
    'Offer / Promotion: ' + campaign.offer,
    'Sponsored Message: ' + campaign.copy,
    'Duration: ' + campaign.duration,
    'Budget: ' + campaign.budget + ' (INR ' + campaign.amountInr + ')',
    'Image attached: ' + (campaign.imageName || (campaign.imageDataUrl ? 'Yes' : 'No')),
    'Banner attached: ' + (campaign.bannerName || (campaign.bannerDataUrl ? 'Yes' : 'No')),
    'Submitted At: ' + campaign.createdAt
  ].join('\n');

  const html = '<div style="font-family:Arial,sans-serif;max-width:620px;margin:0 auto;padding:20px;border:1px solid #d9dfda;border-radius:12px;">' +
    '<h2 style="color:#0E7C66;margin-top:0;">New Marketing Campaign Submission</h2>' +
    '<p><strong>Campaign ID:</strong> ' + escapeHtml(campaign.id) + '</p>' +
    '<p><strong>Business / Shop:</strong> ' + escapeHtml(campaign.business) + '</p>' +
    '<p><strong>Contact Email:</strong> ' + escapeHtml(campaign.email) + '</p>' +
    '<p><strong>Website / URL:</strong> ' + escapeHtml(campaign.url || 'Not provided') + '</p>' +
    '<p><strong>Promoting:</strong> ' + escapeHtml(campaign.offer) + '</p>' +
    '<p><strong>Sponsored Message:</strong><br>' + escapeHtml(campaign.copy) + '</p>' +
    '<p><strong>Duration:</strong> ' + escapeHtml(campaign.duration) + ' &middot; <strong>Budget:</strong> ' + escapeHtml(campaign.budget) + '</p>' +
    '<p style="color:#5B6B64;font-size:12px;">Status: Pending Razorpay checkout. Once paid, this ad automatically activates in Cleadsy Chat.</p>' +
    '</div>';

  return deliverEmail({
    replyTo: campaign.email,
    subject: subject,
    text: text,
    html: html
  });
}

function sendPaymentConfirmationEmail(details) {
  const subject = '[Cleadsy Payment Confirmed] ' + details.title + ' (INR ' + details.amountInr + ')';
  const text = [
    'Razorpay Payment Verified & Activated',
    '--------------------------------------',
    'Category: ' + details.category,
    'Item: ' + details.title,
    'Amount Paid: INR ' + details.amountInr,
    'Razorpay Order ID: ' + details.orderId,
    'Razorpay Payment ID: ' + details.paymentId,
    'Customer Email: ' + (details.customerEmail || 'Not provided'),
    'Verified At: ' + new Date().toISOString()
  ].join('\n');

  const html = '<div style="font-family:Arial,sans-serif;max-width:620px;margin:0 auto;padding:20px;border:1px solid #d9dfda;border-radius:12px;">' +
    '<h2 style="color:#0E7C66;margin-top:0;">Razorpay Payment Verified</h2>' +
    '<p><strong>Category:</strong> ' + escapeHtml(details.category) + '</p>' +
    '<p><strong>Item:</strong> ' + escapeHtml(details.title) + '</p>' +
    '<p><strong>Amount Paid:</strong> ₹' + escapeHtml(String(details.amountInr)) + '</p>' +
    '<p><strong>Order ID:</strong> ' + escapeHtml(details.orderId) + '</p>' +
    '<p><strong>Payment ID:</strong> ' + escapeHtml(details.paymentId) + '</p>' +
    '<p><strong>Customer Email:</strong> ' + escapeHtml(details.customerEmail || 'Not provided') + '</p>' +
    '</div>';

  return deliverEmail({
    replyTo: details.customerEmail || undefined,
    subject: subject,
    text: text,
    html: html
  });
}

module.exports = {
  deliverEmail: deliverEmail,
  sendMarketingSubmissionEmail: sendMarketingSubmissionEmail,
  sendPaymentConfirmationEmail: sendPaymentConfirmationEmail
};
