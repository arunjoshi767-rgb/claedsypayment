# Cleadsy Payment & Live Ad Sync Backend (Node.js)

Real-time Razorpay payment gateway backend for Cleadsy (`index.html` and `cleadsy-chat-updated (6).html`) with zero external runtime dependencies.

## Features
- **Pricing Plans (Monthly & Yearly)**: Authoritative server-side INR pricing for Starter (`₹320/mo`, `₹3,200/yr`), Plus (`₹750/mo`, `₹7,500/yr`), Pro (`₹1,280/mo`, `₹12,800/yr`), Ultra (`₹3,520/mo`, `₹35,200/yr`), Team (`₹7,250/mo`, `₹72,500/yr`), and Business (`₹12,750/mo`, `₹1,27,500/yr`).
- **Marketing Section (Email on Submit → Razorpay → Live Chatbot Suggestions)**:
  1. `POST /api/marketing/submit` saves the campaign and **immediately emails** the marketing form details to `ADMIN_EMAIL` before checkout.
  2. `POST /api/payment/create-order` & `POST /api/payment/verify` process and verify live Razorpay payments.
  3. Upon verification, the campaign is activated (`status: 'active'`) and pushed in real time via Server-Sent Events (`GET /api/ads/stream`) and `GET /api/ads/active` to `cleadsy-chat-updated (6).html`, which displays Sponsored Suggestions on the welcome screen, after chatbot replies, and in AI context.
- **AI Bot Integration Section**: Supports Starter (`₹499/mo`), Growth (`₹999/mo`), and Business (`₹4,999/mo`) plans with Razorpay checkout and live embed script generation (`GET /api/bot/embed.js?id=...`).
- **Real-time Webhooks**: `POST /api/payment/webhook` with HMAC-SHA256 `X-Razorpay-Signature` verification.

## Setup & Run
1. Open `.env` and set your `ADMIN_EMAIL` and email transport:
   - **Gmail / SMTP**: set `SMTP_USER` and a Gmail App Password in `SMTP_PASS`.
   - **Or Resend (great for Render)**: set `RESEND_API_KEY` and `ADMIN_EMAIL`.
2. Start the server:
   ```bash
   node server.js
   ```
3. Open `http://localhost:5000/` for the main website and `http://localhost:5000/chat` for the chatbot.
4. Run tests:
   ```bash
   npm test
   ```
