/**
 * Convertly — Express Backend
 * Stripe Checkout · Monthly Subscriptions · Webhook Handling
 *
 * Routes:
 *   POST /api/create-checkout-session  → Start Stripe Checkout
 *   GET  /api/session-status           → Check user premium status
 *   POST /webhook                      → Stripe webhook handler
 *   POST /api/cancel-subscription      → Cancel subscription
 *   GET  /api/subscription-info        → Get subscription details
 */

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const { v4: uuidv4 } = require("uuid");
const rateLimit = require("express-rate-limit");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);

const app = express();
const PORT = process.env.PORT || 4000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:3000";

// ─────────────────────────────────────────────
//  In-memory user store
//  ⚠️  Replace with a real database (PostgreSQL,
//      MongoDB, Supabase, etc.) in production.
// ─────────────────────────────────────────────
const users = new Map();
// Shape: {
//   userId: string,
//   isPremium: boolean,
//   stripeCustomerId: string | null,
//   stripeSubscriptionId: string | null,
//   subscriptionStatus: string,   // 'active' | 'canceled' | 'past_due' | null
//   currentPeriodEnd: number | null,  // unix timestamp
//   dailyConversions: { date: string, count: number },
// }

// ─────────────────────────────────────────────
//  Middleware
// ─────────────────────────────────────────────

// Stripe webhook MUST receive the raw body — register before express.json()
app.post(
  "/webhook",
  express.raw({ type: "application/json" }),
  handleStripeWebhook
);

app.use(express.json());
app.use(cookieParser());
app.use(
  cors({
    origin: [
      "https://convertly-frontend.netlify.app",
      "https://69c2d0c46ff559cbfa72b454--convertly-frontend.netlify.app",
      "http://localhost:3000",
      "http://localhost:5173",
    ],
    credentials: true,
  })
);

// Rate limiter — prevent abuse on checkout endpoint
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: { error: "Too many requests. Please try again later." },
});

// ─────────────────────────────────────────────
//  Helper — get or create a user from cookie
// ─────────────────────────────────────────────
function getOrCreateUser(req, res) {
  let userId = req.cookies?.convertly_uid;

  if (!userId || !users.has(userId)) {
    userId = uuidv4();
    // Set cookie: 1 year expiry, httpOnly, sameSite
    res.cookie("convertly_uid", userId, {
      maxAge: 365 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: "none",
      secure: process.env.NODE_ENV === "production",
    });

    users.set(userId, {
      userId,
      isPremium: false,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      subscriptionStatus: null,
      currentPeriodEnd: null,
      dailyConversions: { date: "", count: 0 },
    });
  }

  return { userId, user: users.get(userId) };
}

// ─────────────────────────────────────────────
//  Helper — check daily free limit
// ─────────────────────────────────────────────
const FREE_DAILY_LIMIT = 5;

function checkFreeLimit(user) {
  const today = new Date().toDateString();
  if (user.dailyConversions.date !== today) {
    user.dailyConversions = { date: today, count: 0 };
  }
  return user.dailyConversions.count < FREE_DAILY_LIMIT;
}

function incrementConversion(user) {
  const today = new Date().toDateString();
  if (user.dailyConversions.date !== today) {
    user.dailyConversions = { date: today, count: 0 };
  }
  user.dailyConversions.count++;
}

// ─────────────────────────────────────────────
//  POST /api/create-checkout-session
//  Frontend calls this when user clicks "Upgrade"
// ─────────────────────────────────────────────
app.post("/api/create-checkout-session", checkoutLimiter, async (req, res) => {
  try {
    const { user, userId } = getOrCreateUser(req, res);

    // Don't let already-premium users start a new subscription
    if (user.isPremium && user.subscriptionStatus === "active") {
      return res.status(400).json({
        error: "You already have an active Premium subscription.",
      });
    }

    // Create or reuse a Stripe Customer
    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        metadata: { convertly_user_id: userId },
      });
      customerId = customer.id;
      user.stripeCustomerId = customerId;
    }

    // Create the Checkout Session
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      payment_method_types: ["card"],
      line_items: [
        {
          price: process.env.STRIPE_PRICE_ID, // $9/month recurring price
          quantity: 1,
        },
      ],
      mode: "subscription",

      // Where to send the user after payment
      success_url: `${FRONTEND_URL}/convertly.html?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${FRONTEND_URL}?payment=canceled`,

      // Pre-fill customer email if we have it
      // customer_email: user.email,  // uncomment if you collect emails

      // Allow promo codes
      allow_promotion_codes: true,

      // Show a trial period (optional — remove if not needed)
      // subscription_data: { trial_period_days: 7 },

      // Pass userId so we can identify the user in the webhook
      metadata: {
        convertly_user_id: userId,
      },
    });

    res.json({
      url: session.url,         // Redirect the frontend to this URL
      sessionId: session.id,
    });
  } catch (err) {
    console.error("❌ Checkout session error:", err.message);
    res.status(500).json({ error: "Failed to create checkout session." });
  }
});

// ─────────────────────────────────────────────
//  GET /api/session-status
//  Called on page load to restore premium state
// ─────────────────────────────────────────────
app.get("/api/session-status", (req, res) => {
  const { user } = getOrCreateUser(req, res);

  const today = new Date().toDateString();
  const dailyCount =
    user.dailyConversions.date === today ? user.dailyConversions.count : 0;

  res.json({
    isPremium: user.isPremium,
    subscriptionStatus: user.subscriptionStatus,
    currentPeriodEnd: user.currentPeriodEnd,
    dailyConversionsUsed: dailyCount,
    dailyLimit: FREE_DAILY_LIMIT,
    canConvert: user.isPremium || dailyCount < FREE_DAILY_LIMIT,
  });
});

// ─────────────────────────────────────────────
//  POST /api/record-conversion
//  Called after each successful conversion
// ─────────────────────────────────────────────
app.post("/api/record-conversion", (req, res) => {
  const { user } = getOrCreateUser(req, res);

  if (!user.isPremium && !checkFreeLimit(user)) {
    return res.status(403).json({
      error: "Daily limit reached. Upgrade to Premium.",
      limitReached: true,
    });
  }

  if (!user.isPremium) {
    incrementConversion(user);
  }

  const today = new Date().toDateString();
  const remaining = user.isPremium
    ? Infinity
    : FREE_DAILY_LIMIT - (user.dailyConversions.date === today ? user.dailyConversions.count : 0);

  res.json({ success: true, remaining });
});

// ─────────────────────────────────────────────
//  GET /api/subscription-info
//  Show the user their subscription details
// ─────────────────────────────────────────────
app.get("/api/subscription-info", async (req, res) => {
  const { user } = getOrCreateUser(req, res);

  if (!user.stripeSubscriptionId) {
    return res.json({ hasSubscription: false });
  }

  try {
    const subscription = await stripe.subscriptions.retrieve(
      user.stripeSubscriptionId
    );
    res.json({
      hasSubscription: true,
      status: subscription.status,
      currentPeriodEnd: subscription.current_period_end,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      plan: subscription.items.data[0]?.plan,
    });
  } catch (err) {
    res.status(500).json({ error: "Could not fetch subscription info." });
  }
});

// ─────────────────────────────────────────────
//  POST /api/cancel-subscription
//  Cancels at end of billing period
// ─────────────────────────────────────────────
app.post("/api/cancel-subscription", async (req, res) => {
  const { user } = getOrCreateUser(req, res);

  if (!user.stripeSubscriptionId) {
    return res.status(400).json({ error: "No active subscription found." });
  }

  try {
    // Cancel at period end — user keeps access until billing cycle ends
    const subscription = await stripe.subscriptions.update(
      user.stripeSubscriptionId,
      { cancel_at_period_end: true }
    );

    res.json({
      success: true,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      currentPeriodEnd: subscription.current_period_end,
      message: `Your subscription will be canceled on ${new Date(
        subscription.current_period_end * 1000
      ).toLocaleDateString()}. You keep Premium access until then.`,
    });
  } catch (err) {
    console.error("❌ Cancel error:", err.message);
    res.status(500).json({ error: "Failed to cancel subscription." });
  }
});

// ─────────────────────────────────────────────
//  POST /api/create-portal-session
//  Opens Stripe Customer Portal (manage billing)
// ─────────────────────────────────────────────
app.post("/api/create-portal-session", async (req, res) => {
  const { user } = getOrCreateUser(req, res);

  if (!user.stripeCustomerId) {
    return res.status(400).json({ error: "No billing account found." });
  }

  try {
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: FRONTEND_URL,
    });
    res.json({ url: portalSession.url });
  } catch (err) {
    console.error("❌ Portal error:", err.message);
    res.status(500).json({ error: "Failed to open billing portal." });
  }
});

// ─────────────────────────────────────────────
//  POST /webhook  (registered before json middleware)
//  Stripe sends events here — ALWAYS verify signature
// ─────────────────────────────────────────────
async function handleStripeWebhook(req, res) {
  const sig = req.headers["stripe-signature"];

  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("❌ Webhook signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`✅ Webhook received: ${event.type}`);

  // ── Handle Stripe events ──────────────────
  switch (event.type) {

    // Payment succeeded → activate Premium
    case "checkout.session.completed": {
      const session = event.data.object;
      await activatePremium(session);
      break;
    }

    // Subscription renewed successfully
    case "invoice.payment_succeeded": {
      const invoice = event.data.object;
      if (invoice.billing_reason === "subscription_cycle") {
        console.log(`🔄 Subscription renewed for customer: ${invoice.customer}`);
        // Update period end in your DB here
        updatePeriodEnd(invoice.customer, invoice.lines.data[0]?.period?.end);
      }
      break;
    }

    // Payment failed → warn user, keep access briefly
    case "invoice.payment_failed": {
      const invoice = event.data.object;
      console.warn(`⚠️  Payment failed for customer: ${invoice.customer}`);
      markPaymentFailed(invoice.customer);
      // In production: send an email to the user asking them to update their card
      break;
    }

    // Subscription canceled or expired → remove Premium
    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      deactivatePremium(subscription.customer);
      break;
    }

    // Subscription updated (e.g. cancel_at_period_end changed)
    case "customer.subscription.updated": {
      const subscription = event.data.object;
      handleSubscriptionUpdate(subscription);
      break;
    }

    default:
      // Ignore unhandled event types
      break;
  }

  // Always return 200 quickly — Stripe will retry if it doesn't get one
  res.json({ received: true });
}

// ─────────────────────────────────────────────
//  Webhook action helpers
// ─────────────────────────────────────────────

async function activatePremium(session) {
  const userId = session.metadata?.convertly_user_id;
  if (!userId) return;

  const user = users.get(userId);
  if (!user) return;

  // Retrieve full subscription from Stripe
  const subscription = await stripe.subscriptions.retrieve(
    session.subscription
  );

  user.isPremium = true;
  user.stripeSubscriptionId = subscription.id;
  user.subscriptionStatus = subscription.status;
  user.currentPeriodEnd = subscription.current_period_end;

  console.log(`⭐ Premium activated for user: ${userId}`);
}

function deactivatePremium(stripeCustomerId) {
  for (const [, user] of users) {
    if (user.stripeCustomerId === stripeCustomerId) {
      user.isPremium = false;
      user.subscriptionStatus = "canceled";
      console.log(`❌ Premium deactivated for customer: ${stripeCustomerId}`);
      return;
    }
  }
}

function markPaymentFailed(stripeCustomerId) {
  for (const [, user] of users) {
    if (user.stripeCustomerId === stripeCustomerId) {
      user.subscriptionStatus = "past_due";
      return;
    }
  }
}

function updatePeriodEnd(stripeCustomerId, periodEnd) {
  for (const [, user] of users) {
    if (user.stripeCustomerId === stripeCustomerId) {
      user.currentPeriodEnd = periodEnd;
      return;
    }
  }
}

function handleSubscriptionUpdate(subscription) {
  for (const [, user] of users) {
    if (user.stripeSubscriptionId === subscription.id) {
      user.subscriptionStatus = subscription.status;
      user.currentPeriodEnd = subscription.current_period_end;

      // If cancel_at_period_end is true, Premium continues until period ends
      if (subscription.cancel_at_period_end) {
        console.log(`📅 Subscription set to cancel at period end for sub: ${subscription.id}`);
      }
      return;
    }
  }
}


// ─────────────────────────────────────────────
//  Root route
// ─────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({ name: "Convertly API", status: "running" });
});

// ─────────────────────────────────────────────
//  Health check
// ─────────────────────────────────────────────

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    usersInMemory: users.size,
  });
});

// ─────────────────────────────────────────────
//  Start server
// ─────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║   Convertly Backend — Running        ║
  ║   http://localhost:${PORT}              ║
  ╚══════════════════════════════════════╝

  Stripe mode: ${process.env.STRIPE_SECRET_KEY?.startsWith("sk_live") ? "🟢 LIVE" : "🟡 TEST"}
  Frontend:    ${FRONTEND_URL}

  Routes:
    POST /api/create-checkout-session
    GET  /api/session-status
    POST /api/record-conversion
    POST /api/cancel-subscription
    POST /api/create-portal-session
    GET  /api/subscription-info
    POST /webhook
    GET  /health
  `);
});
