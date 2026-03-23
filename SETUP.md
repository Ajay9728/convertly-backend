# Convertly — Stripe Payment Integration Guide

## Tech Stack
- **Backend:** Node.js + Express
- **Payments:** Stripe Checkout (hosted page)
- **Billing:** Monthly subscription — $9/mo
- **User identity:** Cookie-based (httpOnly, no login required)

---

## 📁 File Structure

```
convertly-backend/
  server.js              ← Express API server
  frontend-payment.js    ← Drop into your HTML
  package.json
  .env.example           ← Copy to .env and fill in
  .env                   ← Your secrets (never commit this)
  SETUP.md               ← This file
```

---

## ⚡ Quick Start (5 steps)

### Step 1 — Install dependencies
```bash
cd convertly-backend
npm install
```

### Step 2 — Set up your Stripe account
1. Sign up at **https://dashboard.stripe.com**
2. Go to **Developers → API Keys**
3. Copy your **Secret key** (`sk_test_...`) and **Publishable key** (`pk_test_...`)

### Step 3 — Create your subscription product
1. In Stripe Dashboard → **Products → Add Product**
2. Name: `Convertly Premium`
3. Click **Add Price**:
   - Pricing model: **Recurring**
   - Price: **$9.00**
   - Billing period: **Monthly**
4. Copy the **Price ID** (`price_...`)

### Step 4 — Configure environment variables
```bash
cp .env.example .env
```
Then edit `.env` and fill in:
```env
STRIPE_SECRET_KEY=sk_test_your_key_here
STRIPE_PUBLISHABLE_KEY=pk_test_your_key_here
STRIPE_PRICE_ID=price_your_price_id_here
STRIPE_WEBHOOK_SECRET=whsec_...   # see step 5
FRONTEND_URL=http://localhost:3000
SESSION_SECRET=any_long_random_string
```

### Step 5 — Set up the webhook (for local testing)
Install the Stripe CLI: https://stripe.com/docs/stripe-cli

```bash
# In a new terminal window:
stripe login
stripe listen --forward-to localhost:4000/webhook
```
Copy the webhook signing secret (`whsec_...`) shown in the terminal
and paste it into your `.env` as `STRIPE_WEBHOOK_SECRET`.

### Step 6 — Start the server
```bash
npm run dev   # development (auto-restarts)
npm start     # production
```

---

## 🎯 How the Payment Flow Works

```
┌─────────────┐      POST /api/create-checkout-session
│  User clicks │ ──────────────────────────────────────► ┌──────────────┐
│  "Upgrade"   │                                          │  Your Server │
└─────────────┘                                          └──────┬───────┘
                                                                │ stripe.checkout
                                                                │ .sessions.create()
                                                                ▼
                                                         ┌──────────────┐
                                                         │  Stripe API  │
                                                         └──────┬───────┘
                                                                │ returns session.url
                                                                ▼
┌─────────────┐   redirect to session.url              ┌──────────────────┐
│  Browser    │ ◄───────────────────────────────────── │  Your Server     │
└──────┬──────┘                                        └──────────────────┘
       │ User lands on Stripe-hosted page
       ▼
┌─────────────────────────┐
│  Stripe Checkout Page   │  ← Stripe handles card details,
│  (stripe.com domain)    │    3D Secure, fraud detection,
└──────────┬──────────────┘    PCI compliance — you never
           │                   touch card data!
           │ Payment succeeds
           ▼
┌──────────────────────────┐    webhook: checkout.session.completed
│  success_url redirect    │ ──────────────────────────────────────► ┌──────────┐
│  ?payment=success        │                                          │  /webhook│
└──────────────────────────┘                                          └────┬─────┘
                                                                           │ Activate
                                                                           │ Premium
                                                                           ▼
                                                                     user.isPremium = true
```

---

## 🔗 API Reference

| Method | Route | Description |
|--------|-------|-------------|
| `POST` | `/api/create-checkout-session` | Start Stripe Checkout — returns `{ url }` |
| `GET`  | `/api/session-status` | Get user's current plan & usage |
| `POST` | `/api/record-conversion` | Record a conversion (enforces free limit) |
| `POST` | `/api/cancel-subscription` | Cancel at period end |
| `POST` | `/api/create-portal-session` | Open Stripe billing portal |
| `GET`  | `/api/subscription-info` | Full subscription details |
| `POST` | `/webhook` | Stripe webhook receiver |
| `GET`  | `/health` | Server health check |

---

## 🧪 Testing Payments

Use Stripe's test card numbers (no real money):

| Scenario | Card Number | Exp | CVC |
|----------|-------------|-----|-----|
| ✅ Success | `4242 4242 4242 4242` | any future | any |
| ❌ Decline | `4000 0000 0000 0002` | any future | any |
| 🔐 3D Secure | `4000 0025 0000 3155` | any future | any |
| ⚠️ Insufficient funds | `4000 0000 0000 9995` | any future | any |

---

## 🌐 Deploying to Production

### Change these for production:

**`.env`**
```env
NODE_ENV=production
STRIPE_SECRET_KEY=sk_live_...        # Use LIVE keys
STRIPE_PUBLISHABLE_KEY=pk_live_...
FRONTEND_URL=https://yoursite.com
```

**Stripe Dashboard → Webhooks**
1. Go to **Developers → Webhooks → Add endpoint**
2. URL: `https://yourserver.com/webhook`
3. Events to listen for:
   - `checkout.session.completed`
   - `invoice.payment_succeeded`
   - `invoice.payment_failed`
   - `customer.subscription.deleted`
   - `customer.subscription.updated`
4. Copy the **Signing secret** → `STRIPE_WEBHOOK_SECRET`

### Recommended hosting:
- **Railway** — `railway up` (easiest, ~$5/mo)
- **Render** — free tier available
- **Fly.io** — very fast, global
- **AWS EC2 / DigitalOcean** — full control

---

## ⚠️  Production Checklist

- [ ] Replace in-memory `users` Map with a real database
- [ ] Add email collection (Stripe can pre-fill checkout email)
- [ ] Set up email notifications (payment failed, subscription ending)
- [ ] Use LIVE Stripe keys
- [ ] Configure production webhook endpoint in Stripe Dashboard
- [ ] Enable HTTPS on your server
- [ ] Set `NODE_ENV=production`
- [ ] Set `secure: true` on cookies (requires HTTPS)
- [ ] Set up error monitoring (Sentry)
- [ ] Set up logging (Winston, Pino)

---

## 💾 Replacing the In-Memory Store with a Database

The current `server.js` uses a `Map` for simplicity.
For production, replace it with any database:

**PostgreSQL (recommended) — user table schema:**
```sql
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cookie_id VARCHAR(36) UNIQUE NOT NULL,
  is_premium BOOLEAN DEFAULT false,
  stripe_customer_id VARCHAR(255),
  stripe_subscription_id VARCHAR(255),
  subscription_status VARCHAR(50),
  current_period_end BIGINT,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE conversions (
  id SERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  tool_id VARCHAR(50),
  file_size_bytes BIGINT,
  converted_at TIMESTAMP DEFAULT NOW()
);
```

**Recommended ORM:** Prisma (`npm install prisma @prisma/client`)

---

## 📞 Support

Stripe docs: https://stripe.com/docs/checkout/quickstart
Stripe test cards: https://stripe.com/docs/testing
Webhook testing: https://stripe.com/docs/webhooks/test
