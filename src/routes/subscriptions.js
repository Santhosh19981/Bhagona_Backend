const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const Razorpay = require("razorpay");
const db = require("../db");

/**
 * Subscription plans for chefs and vendors
 * ----------------------------------------------------------------------------
 * subscription_plans      tiers the admin defines (Basic ₹0, Premium, Pro, ...)
 *   applies_to            'chef' | 'vendor' | 'both'
 *   price                 ₹ per billing period; 0 = free plan, no payment needed
 *   duration_months       length of one period; NULL = never expires
 *   priority              listing rank: customers see partners on higher-priority plans first
 *
 * partner_subscriptions   one row per plan a partner has held; at most one is 'active'
 *   status                'active' | 'superseded' (replaced by an upgrade) | 'expired' | 'cancelled'
 *   source                'registration' | 'upgrade' | 'renewal' | 'admin'
 *
 * subscription_payments   one row per Razorpay order for a plan. The amount is set here from the
 *                         plan's price, never taken from the client.
 *   status                'created' -> 'paid' (signature verified) -> 'used' (subscription made)
 *
 * A partner with no active subscription counts as being on the free plan for their role (if
 * the admin set one up); expired paid plans fall back to it.
 *
 * Roles (Users.role): 2 = chef, 3 = vendor, 4 = admin.
 */

const ROLE_CHEF = 2;
const ROLE_VENDOR = 3;
const ROLE_ADMIN = 4;
const THEMES = ["slate", "blue", "emerald", "orange", "purple", "gold"];
const APPLIES_TO = ["chef", "vendor", "both"];
const MAX_PRICE = 1000000;

const razorpayKeyId = () => (process.env.RAZORPAY_KEY_ID || "rzp_test_SgBxmI3d2kzrUL").trim();
const razorpaySecret = () => (process.env.RAZORPAY_KEY_SECRET || "C18RjQDbYsbfK0M86AJv3d4b").trim();
let razorpayClient = null;
const razorpay = () => (razorpayClient ||= new Razorpay({ key_id: razorpayKeyId(), key_secret: razorpaySecret() }));

// ── Tables (created on startup if missing, same approach as discounts) ────────
async function ensureTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS subscription_plans (
      id              INT AUTO_INCREMENT PRIMARY KEY,
      name            VARCHAR(60)  NOT NULL,
      tagline         VARCHAR(160) NULL,
      applies_to      ENUM('chef','vendor','both') NOT NULL DEFAULT 'both',
      price           DECIMAL(10,2) NOT NULL DEFAULT 0,
      duration_months INT NULL,
      priority        INT NOT NULL DEFAULT 0,
      features        TEXT NULL,
      theme           VARCHAR(20) NOT NULL DEFAULT 'slate',
      is_popular      TINYINT(1) NOT NULL DEFAULT 0,
      is_active       TINYINT(1) NOT NULL DEFAULT 1,
      created_by      INT NULL,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_subscription_plans_active (is_active)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS subscription_payments (
      id                  INT AUTO_INCREMENT PRIMARY KEY,
      razorpay_order_id   VARCHAR(64) NOT NULL,
      razorpay_payment_id VARCHAR(64) NULL,
      razorpay_signature  VARCHAR(255) NULL,
      plan_id             INT NOT NULL,
      plan_name           VARCHAR(60) NULL,
      user_id             INT NULL,
      role                INT NULL,
      purpose             ENUM('registration','upgrade','renewal') NOT NULL,
      amount              DECIMAL(10,2) NOT NULL,
      currency            VARCHAR(8) NOT NULL DEFAULT 'INR',
      status              ENUM('created','paid','used','failed') NOT NULL DEFAULT 'created',
      email               VARCHAR(255) NULL,
      mobile              VARCHAR(100) NULL,
      payer_name          VARCHAR(255) NULL,
      paid_at             DATETIME NULL,
      created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_subscription_payments_order (razorpay_order_id),
      INDEX idx_subscription_payments_user (user_id)
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS partner_subscriptions (
      id           INT AUTO_INCREMENT PRIMARY KEY,
      user_id      INT NOT NULL,
      plan_id      INT NOT NULL,
      plan_name    VARCHAR(60) NOT NULL,
      price        DECIMAL(10,2) NOT NULL DEFAULT 0,
      amount_paid  DECIMAL(10,2) NOT NULL DEFAULT 0,
      status       ENUM('active','superseded','expired','cancelled') NOT NULL DEFAULT 'active',
      source       ENUM('registration','upgrade','renewal','admin') NOT NULL,
      start_date   DATETIME NOT NULL,
      end_date     DATETIME NULL,
      payment_id   INT NULL,
      assigned_by  INT NULL,
      note         VARCHAR(255) NULL,
      created_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at   TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_partner_subscriptions_user (user_id, status),
      INDEX idx_partner_subscriptions_plan (plan_id)
    )
  `);
}
const ready = ensureTables().catch((err) => console.error("subscription tables init failed:", err.message));

// ── Helpers ───────────────────────────────────────────────────────────────────
const isBlank = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const round2 = (n) => Math.round(n * 100) / 100;
const roleKey = (role) => (Number(role) === ROLE_CHEF ? "chef" : Number(role) === ROLE_VENDOR ? "vendor" : null);
const planFitsRole = (plan, role) => plan.applies_to === "both" || plan.applies_to === roleKey(role);

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function parseFeatures(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.map((f) => String(f).trim()).filter(Boolean) : [];
  } catch {
    return String(raw).split("\n").map((f) => f.trim()).filter(Boolean);
  }
}

function normalizePlan(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name,
    tagline: row.tagline || "",
    applies_to: row.applies_to,
    price: Number(row.price) || 0,
    duration_months: row.duration_months === null ? null : Number(row.duration_months),
    priority: Number(row.priority) || 0,
    features: parseFeatures(row.features),
    theme: THEMES.includes(row.theme) ? row.theme : "slate",
    is_popular: Number(row.is_popular) === 1 ? 1 : 0,
    is_active: Number(row.is_active) === 1 ? 1 : 0,
    is_free: !(Number(row.price) > 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** SQL expression for the end of a period that starts at `startSql`. */
const endDateSql = (startSql) => `IF(? IS NULL, NULL, DATE_ADD(${startSql}, INTERVAL ? MONTH))`;

async function getPlan(id, conn = db) {
  const [rows] = await conn.query("SELECT * FROM subscription_plans WHERE id = ?", [id]);
  return normalizePlan(rows[0]);
}

/** Active plans a chef (2) or vendor (3) can pick, cheapest/lowest tier first. */
async function getPlansForRole(role) {
  const key = roleKey(role);
  if (!key) return [];
  const [rows] = await db.query(
    `SELECT * FROM subscription_plans
      WHERE is_active = 1 AND applies_to IN ('both', ?)
      ORDER BY priority ASC, price ASC, id ASC`,
    [key]
  );
  return rows.map(normalizePlan);
}

/** Free plan a partner falls back to when they have no active paid plan. */
function freePlanOf(plans) {
  return plans.filter((p) => p.is_free).sort((a, b) => a.priority - b.priority || a.id - b.id)[0] || null;
}

/** Marks subscriptions whose period has ended as expired. Cheap; runs before reads. */
async function expireLapsed() {
  await db.query(
    "UPDATE partner_subscriptions SET status = 'expired' WHERE status = 'active' AND end_date IS NOT NULL AND end_date <= NOW()"
  );
}

/**
 * Current plan of each partner: Map(user_id -> summary).
 * Partners without an active subscription get the free plan for their role (is_fallback: true),
 * or null when there is none.
 */
async function getEffectiveSubscriptions(users) {
  const result = new Map();
  const list = (users || []).filter((u) => Number(u.user_id) > 0);
  if (!list.length) return result;
  await ready;
  await expireLapsed();

  const ids = [...new Set(list.map((u) => Number(u.user_id)))];
  const [rows] = await db.query(
    `SELECT s.id, s.user_id, s.plan_id, s.plan_name, s.price, s.amount_paid, s.source,
            s.start_date, s.end_date, p.priority, p.theme, p.name AS current_plan_name, p.price AS plan_price
       FROM partner_subscriptions s
       LEFT JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.status = 'active' AND s.user_id IN (?)
      ORDER BY s.id DESC`,
    [ids]
  );
  const [planRows] = await db.query("SELECT * FROM subscription_plans WHERE is_active = 1");
  const plans = planRows.map(normalizePlan);
  const freeFor = {
    chef: freePlanOf(plans.filter((p) => planFitsRole(p, ROLE_CHEF))),
    vendor: freePlanOf(plans.filter((p) => planFitsRole(p, ROLE_VENDOR))),
  };

  rows.forEach((r) => {
    const uid = Number(r.user_id);
    if (result.has(uid)) return; // newest active row wins
    result.set(uid, {
      subscription_id: Number(r.id),
      plan_id: Number(r.plan_id),
      name: r.current_plan_name || r.plan_name,
      theme: THEMES.includes(r.theme) ? r.theme : "slate",
      priority: Number(r.priority) || 0,
      price: Number(r.price) || 0,
      amount_paid: Number(r.amount_paid) || 0,
      is_paid: Number(r.price) > 0, // paid tier (an admin may have granted it without payment)
      source: r.source,
      start_date: r.start_date,
      end_date: r.end_date,
      is_fallback: false,
    });
  });

  list.forEach((u) => {
    const uid = Number(u.user_id);
    if (result.has(uid)) return;
    const free = freeFor[roleKey(u.role)] || null;
    result.set(uid, free ? {
      subscription_id: null, plan_id: free.id, name: free.name, theme: free.theme, priority: free.priority,
      price: 0, amount_paid: 0, is_paid: false, source: null, start_date: null, end_date: null, is_fallback: true,
    } : null);
  });
  return result;
}

/**
 * Customer listings: adds `subscription` to each chef/vendor row and orders the rows by plan
 * priority (highest first), then rating. Never throws: listings keep working without plans.
 */
async function attachAndSortBySubscription(rows, role) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  try {
    const subs = await getEffectiveSubscriptions(rows.map((r) => ({ user_id: r.user_id, role })));
    rows.forEach((r, i) => {
      const s = subs.get(Number(r.user_id)) || null;
      r.subscription = s ? { plan_id: s.plan_id, name: s.name, theme: s.theme, priority: s.priority, is_paid: s.is_paid } : null;
      r.plan_rank = s ? s.priority : -1;
      r._order = i;
    });
    rows.sort((a, b) =>
      (b.plan_rank - a.plan_rank) || ((Number(b.rating) || 0) - (Number(a.rating) || 0)) || (a._order - b._order));
    rows.forEach((r) => delete r._order);
  } catch (err) {
    console.error("attachAndSortBySubscription failed:", err.message);
  }
  return rows;
}

/** Adds `subscription` (current plan summary) to admin partner rows ({ id|user_id, role }). */
async function attachSubscriptionSummary(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  try {
    const subs = await getEffectiveSubscriptions(rows.map((r) => ({ user_id: r.user_id ?? r.id, role: r.role })));
    rows.forEach((r) => { r.subscription = subs.get(Number(r.user_id ?? r.id)) || null; });
  } catch (err) {
    console.error("attachSubscriptionSummary failed:", err.message);
  }
  return rows;
}

/** Starts a new active subscription for a user, ending any active one. Returns its id. */
async function startSubscription(conn, { userId, plan, source, amountPaid = 0, paymentId = null, assignedBy = null, note = null, startSql = "NOW()" }) {
  await conn.query(
    "UPDATE partner_subscriptions SET status = 'superseded' WHERE user_id = ? AND status = 'active'",
    [userId]
  );
  const months = plan.duration_months;
  const [res] = await conn.query(
    `INSERT INTO partner_subscriptions
       (user_id, plan_id, plan_name, price, amount_paid, status, source, start_date, end_date, payment_id, assigned_by, note)
     VALUES (?, ?, ?, ?, ?, 'active', ?, ${startSql}, ${endDateSql(startSql)}, ?, ?, ?)`,
    [userId, plan.id, plan.name, plan.price, amountPaid, source, months, months, paymentId, assignedBy, note]
  );
  return res.insertId;
}

function signatureValid(orderId, paymentId, signature) {
  if (!orderId || !paymentId || !signature) return false;
  const expected = crypto.createHmac("sha256", razorpaySecret()).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Checks a Razorpay payment for a plan order and records it as paid.
 * Re-submitting the same verified payment is allowed (e.g. registration retried after an error).
 */
async function verifyPlanPayment({ razorpay_order_id, razorpay_payment_id, razorpay_signature }, expect = {}) {
  if (!signatureValid(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
    throw new HttpError(400, "Payment could not be verified. If money was deducted, contact support with your payment ID.");
  }
  const [rows] = await db.query("SELECT * FROM subscription_payments WHERE razorpay_order_id = ?", [razorpay_order_id]);
  const payment = rows[0];
  if (!payment) throw new HttpError(400, "Unknown payment order.");
  if (expect.purpose && !expect.purpose.includes(payment.purpose)) throw new HttpError(400, "This payment was made for a different purpose.");
  if (expect.planId && Number(payment.plan_id) !== Number(expect.planId)) throw new HttpError(400, "This payment was made for a different plan.");
  if (expect.userId && Number(payment.user_id) !== Number(expect.userId)) throw new HttpError(403, "This payment belongs to another account.");
  if (expect.email && String(payment.email || "").toLowerCase() !== String(expect.email).trim().toLowerCase()) {
    throw new HttpError(400, "This payment was made with a different email address.");
  }
  if (payment.status === "used") throw new HttpError(409, "This payment has already been used.");
  if (payment.status === "paid" && payment.razorpay_payment_id !== razorpay_payment_id) {
    throw new HttpError(409, "This order was already paid with another payment.");
  }
  if (payment.status !== "paid") {
    await db.query(
      `UPDATE subscription_payments
          SET status = 'paid', razorpay_payment_id = ?, razorpay_signature = ?, paid_at = NOW()
        WHERE id = ? AND status IN ('created','failed')`,
      [razorpay_payment_id, razorpay_signature, payment.id]
    );
  }
  return { ...payment, status: "paid", razorpay_payment_id };
}

async function createPlanOrder({ plan, purpose, userId = null, role, email = null, mobile = null, name = null }) {
  const amount = round2(plan.price);
  const order = await razorpay().orders.create({
    amount: Math.round(amount * 100),
    currency: "INR",
    receipt: `plan_${plan.id}_${purpose.slice(0, 3)}_${Date.now()}`.slice(0, 40),
    notes: { type: "subscription", plan_id: String(plan.id), purpose, user_id: userId ? String(userId) : "", email: email || "" },
  });
  await db.query(
    `INSERT INTO subscription_payments
       (razorpay_order_id, plan_id, plan_name, user_id, role, purpose, amount, currency, status, email, mobile, payer_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', 'created', ?, ?, ?)`,
    [order.id, plan.id, plan.name, userId, role, purpose, amount, email, mobile, name]
  );
  return {
    order_id: order.id,
    amount: order.amount,
    currency: order.currency,
    key_id: razorpayKeyId(),
    plan: { id: plan.id, name: plan.name, price: plan.price, duration_months: plan.duration_months },
  };
}

function razorpayErrorMessage(err) {
  return err?.error?.description || err?.message || "Payment gateway error";
}

// ── Registration hook (used by POST /addUser) ─────────────────────────────────
/**
 * Before the partner row is inserted: checks the chosen plan and, for a paid plan, the payment.
 * Returns what `finishRegistration` needs, or null when no plan applies (no plans set up).
 */
async function prepareRegistration(body, role) {
  await ready;
  const plans = await getPlansForRole(role);
  if (!plans.length) return null; // the admin hasn't set up plans: register exactly as before

  let plan;
  if (isBlank(body.plan_id)) {
    // Older registration apps don't send a plan: put them on the free plan when there is one.
    plan = freePlanOf(plans);
    if (!plan) throw new HttpError(400, "Please choose a subscription plan.");
  } else {
    plan = plans.find((p) => p.id === Number(body.plan_id));
    if (!plan) throw new HttpError(400, "The selected plan is no longer available. Please choose another plan.");
  }

  if (plan.is_free) return { plan, payment: null };
  if (isBlank(body.razorpay_order_id) || isBlank(body.razorpay_payment_id)) {
    throw new HttpError(402, `Please complete the payment for the ${plan.name} plan to finish registering.`);
  }

  const payment = await verifyPlanPayment(body, { purpose: ["registration"], planId: plan.id, email: body.email });
  return { plan, payment };
}

/** After the partner row is inserted: starts their subscription and links the payment. */
async function finishRegistration(userId, prepared) {
  if (!prepared) return null;
  const { plan, payment } = prepared;
  const subscriptionId = await startSubscription(db, {
    userId,
    plan,
    source: "registration",
    amountPaid: payment ? Number(payment.amount) : 0,
    paymentId: payment ? payment.id : null,
  });
  if (payment) {
    await db.query("UPDATE subscription_payments SET status = 'used', user_id = ? WHERE id = ?", [userId, payment.id]);
  }
  return { subscription_id: subscriptionId, plan_id: plan.id, plan_name: plan.name };
}

/** On first approval the paid period restarts, so time spent waiting for approval isn't lost. */
async function restartPeriodOnApproval(userId) {
  await ready;
  const [rows] = await db.query(
    `SELECT s.id, s.plan_id, p.duration_months FROM partner_subscriptions s
       LEFT JOIN subscription_plans p ON p.id = s.plan_id
      WHERE s.user_id = ? AND s.status = 'active' AND s.source = 'registration' ORDER BY s.id DESC LIMIT 1`,
    [userId]
  );
  const s = rows[0];
  if (!s) return;
  const months = s.duration_months === null ? null : Number(s.duration_months);
  await db.query(
    `UPDATE partner_subscriptions SET start_date = NOW(), end_date = ${endDateSql("NOW()")} WHERE id = ?`,
    [months, months, s.id]
  );
}

// ── Auth (JWT from /login, sent as "Authorization: Bearer <token>") ───────────
function requireRole(roles) {
  return (req, res, next) => {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    if (!token) return res.status(401).json({ status: false, message: "Please log in again." });
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET || "your_jwt_secret_key");
      if (!roles.includes(Number(decoded.role))) {
        return res.status(403).json({ status: false, message: "You don't have access to this." });
      }
      req.user = { id: Number(decoded.id), role: Number(decoded.role) };
      next();
    } catch {
      return res.status(401).json({ status: false, message: "Your session has expired. Please log in again." });
    }
  };
}
const adminOnly = requireRole([ROLE_ADMIN]);
const partnerOnly = requireRole([ROLE_CHEF, ROLE_VENDOR]);

const handle = (fn) => async (req, res) => {
  try {
    await ready;
    await fn(req, res);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ status: false, message: err.message });
    console.error("Subscriptions error:", err);
    return res.status(500).json({ status: false, message: "Something went wrong. Please try again." });
  }
};

// ── Validation of admin plan input ────────────────────────────────────────────
function validatePlan(body) {
  const errors = {};
  const name = String(body.name || "").trim();
  if (!name) errors.name = "Plan name is required.";
  else if (name.length > 60) errors.name = "Keep the name under 60 characters.";

  const tagline = String(body.tagline || "").trim();
  if (tagline.length > 160) errors.tagline = "Keep the tagline under 160 characters.";

  const appliesTo = String(body.applies_to || "both");
  if (!APPLIES_TO.includes(appliesTo)) errors.applies_to = "Choose who the plan is for.";

  const price = Number(body.price);
  if (isBlank(body.price) || !Number.isFinite(price) || price < 0) errors.price = "Enter a price of ₹0 or more.";
  else if (price > MAX_PRICE) errors.price = "Price is too high.";
  else if (price > 0 && price < 1) errors.price = "Paid plans must cost at least ₹1.";

  let duration = null;
  if (!isBlank(body.duration_months)) {
    duration = Number(body.duration_months);
    if (!Number.isInteger(duration) || duration < 1 || duration > 120) errors.duration_months = "Choose a valid billing period.";
  }

  const priority = isBlank(body.priority) ? 0 : Number(body.priority);
  if (!Number.isInteger(priority) || priority < 0 || priority > 1000) errors.priority = "Listing rank must be a whole number from 0 to 1000.";

  const features = (Array.isArray(body.features) ? body.features : String(body.features || "").split("\n"))
    .map((f) => String(f).trim()).filter(Boolean);
  if (features.length > 20) errors.features = "Add at most 20 features.";
  if (features.some((f) => f.length > 120)) errors.features = "Keep each feature under 120 characters.";

  const theme = THEMES.includes(body.theme) ? body.theme : "slate";

  return {
    errors,
    data: {
      name, tagline: tagline || null, applies_to: appliesTo, price: round2(price || 0),
      duration_months: duration, priority, features: JSON.stringify(features), theme,
      is_popular: Number(body.is_popular) ? 1 : 0,
      is_active: body.is_active === undefined ? 1 : (Number(body.is_active) ? 1 : 0),
    },
  };
}

async function findDuplicateName(name, appliesTo, excludeId = 0) {
  const [rows] = await db.query(
    `SELECT id FROM subscription_plans
      WHERE LOWER(name) = LOWER(?) AND id <> ?
        AND (applies_to = 'both' OR ? = 'both' OR applies_to = ?) LIMIT 1`,
    [name, excludeId, appliesTo, appliesTo]
  );
  return rows.length > 0;
}

// ═════════════════════════════════════════════════════════════════════════════
// Public
// ═════════════════════════════════════════════════════════════════════════════

// GET /subscriptions/plans?role=2|3|chef|vendor   active plans shown on registration
router.get("/plans", handle(async (req, res) => {
  const raw = String(req.query.role || "").toLowerCase();
  const role = raw === "chef" ? ROLE_CHEF : raw === "vendor" ? ROLE_VENDOR : Number(raw);
  if (![ROLE_CHEF, ROLE_VENDOR].includes(role)) throw new HttpError(400, "role must be chef or vendor.");
  const plans = await getPlansForRole(role);
  res.json({ status: true, data: plans });
}));

// POST /subscriptions/registration/order   Razorpay order for a paid plan, before the account exists
router.post("/registration/order", handle(async (req, res) => {
  const role = Number(req.body.role);
  if (![ROLE_CHEF, ROLE_VENDOR].includes(role)) throw new HttpError(400, "Invalid role.");
  const email = String(req.body.email || "").trim();
  const mobile = String(req.body.mobile || "").trim();
  if (!email || !mobile) throw new HttpError(400, "Email and mobile are required.");

  const plan = await getPlan(Number(req.body.plan_id));
  if (!plan || !plan.is_active || !planFitsRole(plan, role)) throw new HttpError(400, "The selected plan is no longer available.");
  if (plan.is_free) throw new HttpError(400, "This plan is free; no payment is needed.");

  // Stop before taking money when registration would fail anyway.
  const [existing] = await db.query("SELECT user_id FROM Users WHERE email = ? OR mobile = ? LIMIT 1", [email, mobile]);
  if (existing.length) throw new HttpError(400, "Email or Mobile already registered");

  try {
    const order = await createPlanOrder({ plan, purpose: "registration", role, email, mobile, name: String(req.body.name || "").trim() || null });
    res.json({ status: true, ...order });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error("Razorpay order (registration) failed:", err);
    throw new HttpError(502, `Could not start the payment: ${razorpayErrorMessage(err)}`);
  }
}));

// POST /subscriptions/registration/verify   optional early check of a registration payment
router.post("/registration/verify", handle(async (req, res) => {
  const payment = await verifyPlanPayment(req.body, { purpose: ["registration"], planId: req.body.plan_id, email: req.body.email });
  res.json({ status: true, message: "Payment verified", plan_id: Number(payment.plan_id) });
}));

// ═════════════════════════════════════════════════════════════════════════════
// Partner (chef / vendor) — My Subscription
// ═════════════════════════════════════════════════════════════════════════════

/** What a partner can do with each plan: current | upgrade | renew | switch_free | lower. */
function planActions(plans, current) {
  const currentPriority = current ? current.priority : -1;
  const currentPrice = current ? current.price : 0;
  return plans.map((p) => {
    let action = "lower";
    if (current && p.id === current.plan_id) action = p.is_free ? "current" : "renew";
    else if (p.priority > currentPriority || (p.priority === currentPriority && p.price > currentPrice)) {
      action = p.is_free ? "switch_free" : "upgrade";
    }
    return { ...p, action };
  });
}

async function loadMySubscription(user) {
  const [urows] = await db.query("SELECT user_id, role, name, isapproved, isactive FROM Users WHERE user_id = ?", [user.id]);
  if (!urows.length) throw new HttpError(404, "Account not found.");
  const me = urows[0];
  const role = Number(me.role);
  const subs = await getEffectiveSubscriptions([{ user_id: me.user_id, role }]);
  const current = subs.get(Number(me.user_id)) || null;
  const plans = await getPlansForRole(role);

  const [history] = await db.query(
    `SELECT s.id, s.plan_id, s.plan_name, s.price, s.amount_paid, s.status, s.source, s.start_date, s.end_date, s.created_at,
            pay.razorpay_payment_id
       FROM partner_subscriptions s
       LEFT JOIN subscription_payments pay ON pay.id = s.payment_id
      WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 50`,
    [me.user_id]
  );

  let currentPlan = null;
  if (current) {
    const full = await getPlan(current.plan_id);
    currentPlan = { ...current, features: full ? full.features : [], duration_months: full ? full.duration_months : null, tagline: full ? full.tagline : "" };
  }
  return {
    role,
    current: currentPlan,
    plans: planActions(plans, current),
    history: history.map((h) => ({ ...h, price: Number(h.price), amount_paid: Number(h.amount_paid) })),
  };
}

/**
 * Upgrade/renewal payments that were verified as paid but never turned into a subscription
 * (e.g. the connection dropped right after paying). Applied in payment order.
 */
async function applyPendingPaidUpgrades(userId) {
  const [rows] = await db.query(
    `SELECT * FROM subscription_payments
      WHERE user_id = ? AND status = 'paid' AND purpose IN ('upgrade','renewal') ORDER BY paid_at ASC, id ASC`,
    [userId]
  );
  for (const payment of rows) {
    const [claim] = await db.query("UPDATE subscription_payments SET status = 'used' WHERE id = ? AND status = 'paid'", [payment.id]);
    if (!claim.affectedRows) continue;
    const plan = await getPlan(payment.plan_id);
    if (!plan) continue;
    await startSubscription(db, { userId, plan, source: payment.purpose, amountPaid: Number(payment.amount), paymentId: payment.id });
  }
}

// GET /subscriptions/me
router.get("/me", partnerOnly, handle(async (req, res) => {
  await applyPendingPaidUpgrades(req.user.id);
  res.json({ status: true, data: await loadMySubscription(req.user) });
}));

// POST /subscriptions/me/order { plan_id }   Razorpay order to upgrade or renew
router.post("/me/order", partnerOnly, handle(async (req, res) => {
  const mine = await loadMySubscription(req.user);
  const target = mine.plans.find((p) => p.id === Number(req.body.plan_id));
  if (!target) throw new HttpError(400, "This plan is not available for your account.");
  if (target.is_free) throw new HttpError(400, "Free plans don't need a payment.");
  if (!["upgrade", "renew"].includes(target.action)) {
    throw new HttpError(400, "You can only upgrade to a higher plan or renew your current plan.");
  }
  const [urows] = await db.query("SELECT email, mobile, name FROM Users WHERE user_id = ?", [req.user.id]);
  const u = urows[0] || {};
  try {
    const order = await createPlanOrder({
      plan: target, purpose: target.action === "renew" ? "renewal" : "upgrade",
      userId: req.user.id, role: mine.role, email: u.email, mobile: u.mobile, name: u.name,
    });
    res.json({ status: true, ...order, prefill: { name: u.name || "", email: u.email || "", contact: u.mobile || "" } });
  } catch (err) {
    console.error("Razorpay order (upgrade) failed:", err);
    throw new HttpError(502, `Could not start the payment: ${razorpayErrorMessage(err)}`);
  }
}));

// POST /subscriptions/me/verify { razorpay_order_id, razorpay_payment_id, razorpay_signature }
router.post("/me/verify", partnerOnly, handle(async (req, res) => {
  const payment = await verifyPlanPayment(req.body, { purpose: ["upgrade", "renewal"], userId: req.user.id });
  const plan = await getPlan(payment.plan_id);
  if (!plan) throw new HttpError(400, "Plan not found.");

  let startSql = "NOW()";
  if (payment.purpose === "renewal") {
    // Renewing early: the new period starts when the current one ends.
    const [cur] = await db.query(
      `SELECT end_date FROM partner_subscriptions
        WHERE user_id = ? AND plan_id = ? AND status = 'active' AND end_date > NOW() ORDER BY id DESC LIMIT 1`,
      [req.user.id, plan.id]
    );
    if (cur.length) startSql = db.escape(cur[0].end_date);
  }
  // Claim the payment first so a double submit can't create two subscriptions.
  const [claim] = await db.query("UPDATE subscription_payments SET status = 'used' WHERE id = ? AND status = 'paid'", [payment.id]);
  if (!claim.affectedRows) throw new HttpError(409, "This payment has already been used.");

  const subscriptionId = await startSubscription(db, {
    userId: req.user.id, plan, source: payment.purpose, amountPaid: Number(payment.amount), paymentId: payment.id, startSql,
  });
  res.json({
    status: true,
    message: payment.purpose === "renewal" ? `${plan.name} renewed` : `You're now on ${plan.name}`,
    subscription_id: subscriptionId,
    data: await loadMySubscription(req.user),
  });
}));

// POST /subscriptions/me/switch-free { plan_id }   move to a free plan (e.g. after a paid plan expired)
router.post("/me/switch-free", partnerOnly, handle(async (req, res) => {
  const mine = await loadMySubscription(req.user);
  const target = mine.plans.find((p) => p.id === Number(req.body.plan_id));
  if (!target || !target.is_free) throw new HttpError(400, "Choose a free plan.");
  if (mine.current && !mine.current.is_fallback && mine.current.is_paid) {
    throw new HttpError(400, "Your paid plan is still active. You can switch when it ends.");
  }
  await startSubscription(db, { userId: req.user.id, plan: target, source: "upgrade" });
  res.json({ status: true, message: `You're now on ${target.name}`, data: await loadMySubscription(req.user) });
}));

// ═════════════════════════════════════════════════════════════════════════════
// Admin
// ═════════════════════════════════════════════════════════════════════════════

// GET /subscriptions/admin/plans   every plan with subscriber counts and revenue
router.get("/admin/plans", adminOnly, handle(async (req, res) => {
  await expireLapsed();
  const [rows] = await db.query("SELECT * FROM subscription_plans ORDER BY priority ASC, price ASC, id ASC");
  const [counts] = await db.query(
    `SELECT plan_id, SUM(status = 'active') AS active_count, COUNT(*) AS total_count
       FROM partner_subscriptions GROUP BY plan_id`
  );
  const [revenue] = await db.query(
    `SELECT plan_id, SUM(amount) AS revenue, COUNT(*) AS payments
       FROM subscription_payments WHERE status IN ('paid','used') GROUP BY plan_id`
  );
  const countOf = new Map(counts.map((c) => [Number(c.plan_id), c]));
  const revenueOf = new Map(revenue.map((r) => [Number(r.plan_id), r]));
  const data = rows.map(normalizePlan).map((p) => ({
    ...p,
    active_subscribers: Number(countOf.get(p.id)?.active_count) || 0,
    total_subscriptions: Number(countOf.get(p.id)?.total_count) || 0,
    revenue: Number(revenueOf.get(p.id)?.revenue) || 0,
    payments: Number(revenueOf.get(p.id)?.payments) || 0,
  }));
  res.json({ status: true, data });
}));

// POST /subscriptions/admin/plans
router.post("/admin/plans", adminOnly, handle(async (req, res) => {
  const { errors, data } = validatePlan(req.body || {});
  if (Object.keys(errors).length) return res.status(400).json({ status: false, message: Object.values(errors)[0], errors });
  if (await findDuplicateName(data.name, data.applies_to)) {
    return res.status(400).json({ status: false, message: "A plan with this name already exists.", errors: { name: "A plan with this name already exists." } });
  }
  const [r] = await db.query(
    `INSERT INTO subscription_plans
       (name, tagline, applies_to, price, duration_months, priority, features, theme, is_popular, is_active, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [data.name, data.tagline, data.applies_to, data.price, data.duration_months, data.priority, data.features,
      data.theme, data.is_popular, data.is_active, req.user.id]
  );
  res.status(201).json({ status: true, message: "Plan created", data: await getPlan(r.insertId) });
}));

// PUT /subscriptions/admin/plans/:id
router.put("/admin/plans/:id", adminOnly, handle(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await getPlan(id);
  if (!existing) throw new HttpError(404, "Plan not found.");
  const { errors, data } = validatePlan({ ...req.body, is_active: req.body.is_active ?? existing.is_active });
  if (Object.keys(errors).length) return res.status(400).json({ status: false, message: Object.values(errors)[0], errors });
  if (await findDuplicateName(data.name, data.applies_to, id)) {
    return res.status(400).json({ status: false, message: "A plan with this name already exists.", errors: { name: "A plan with this name already exists." } });
  }
  await db.query(
    `UPDATE subscription_plans
        SET name = ?, tagline = ?, applies_to = ?, price = ?, duration_months = ?, priority = ?, features = ?,
            theme = ?, is_popular = ?, is_active = ?
      WHERE id = ?`,
    [data.name, data.tagline, data.applies_to, data.price, data.duration_months, data.priority, data.features,
      data.theme, data.is_popular, data.is_active, id]
  );
  res.json({ status: true, message: "Plan updated. Existing subscribers keep the price they paid.", data: await getPlan(id) });
}));

// PATCH /subscriptions/admin/plans/:id/status { is_active }
router.patch("/admin/plans/:id/status", adminOnly, handle(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await getPlan(id);
  if (!existing) throw new HttpError(404, "Plan not found.");
  const isActive = Number(req.body.is_active) ? 1 : 0;
  await db.query("UPDATE subscription_plans SET is_active = ? WHERE id = ?", [isActive, id]);
  res.json({
    status: true,
    message: isActive ? "Plan is live again" : "Plan hidden. Current subscribers keep it until it ends.",
    data: await getPlan(id),
  });
}));

// DELETE /subscriptions/admin/plans/:id   only plans nobody has ever used
router.delete("/admin/plans/:id", adminOnly, handle(async (req, res) => {
  const id = Number(req.params.id);
  const existing = await getPlan(id);
  if (!existing) throw new HttpError(404, "Plan not found.");
  const [[used]] = await db.query(
    `SELECT (SELECT COUNT(*) FROM partner_subscriptions WHERE plan_id = ?) +
            (SELECT COUNT(*) FROM subscription_payments WHERE plan_id = ?) AS n`,
    [id, id]
  );
  if (Number(used.n) > 0) {
    throw new HttpError(409, "Partners have used this plan, so it can't be deleted. Hide it instead to stop new sign-ups.");
  }
  await db.query("DELETE FROM subscription_plans WHERE id = ?", [id]);
  res.json({ status: true, message: "Plan deleted" });
}));

// GET /subscriptions/admin/partners?role=2|3   every chef/vendor with their current plan
router.get("/admin/partners", adminOnly, handle(async (req, res) => {
  const role = Number(req.query.role);
  const where = [ROLE_CHEF, ROLE_VENDOR].includes(role) ? "role = ?" : "role IN (2, 3)";
  const [users] = await db.query(
    `SELECT user_id, name, businessname, email, mobile, role, isapproved, isactive, createdAt
       FROM Users WHERE ${where} ORDER BY user_id DESC`,
    [ROLE_CHEF, ROLE_VENDOR].includes(role) ? [role] : []
  );
  const subs = await getEffectiveSubscriptions(users.map((u) => ({ user_id: u.user_id, role: u.role })));
  const [paid] = await db.query(
    "SELECT user_id, SUM(amount) AS total FROM subscription_payments WHERE status IN ('paid','used') AND user_id IS NOT NULL GROUP BY user_id"
  );
  const paidOf = new Map(paid.map((p) => [Number(p.user_id), Number(p.total) || 0]));
  res.json({
    status: true,
    data: users.map((u) => ({
      ...u,
      role: Number(u.role),
      subscription: subs.get(Number(u.user_id)) || null,
      total_paid: paidOf.get(Number(u.user_id)) || 0,
    })),
  });
}));

// PUT /subscriptions/admin/partners/:userId { plan_id, note }   assign a plan without payment
router.put("/admin/partners/:userId", adminOnly, handle(async (req, res) => {
  const userId = Number(req.params.userId);
  const [urows] = await db.query("SELECT user_id, role, name FROM Users WHERE user_id = ? AND role IN (2, 3)", [userId]);
  if (!urows.length) throw new HttpError(404, "Partner not found.");
  const plan = await getPlan(Number(req.body.plan_id));
  if (!plan) throw new HttpError(400, "Choose a plan.");
  if (!planFitsRole(plan, urows[0].role)) throw new HttpError(400, `${plan.name} isn't available for ${roleKey(urows[0].role)}s.`);
  const note = String(req.body.note || "").trim().slice(0, 255) || null;
  await startSubscription(db, { userId, plan, source: "admin", assignedBy: req.user.id, note });
  res.json({ status: true, message: `${urows[0].name} is now on ${plan.name}` });
}));

// GET /subscriptions/admin/partners/:userId/history
router.get("/admin/partners/:userId/history", adminOnly, handle(async (req, res) => {
  const [rows] = await db.query(
    `SELECT s.id, s.plan_name, s.price, s.amount_paid, s.status, s.source, s.start_date, s.end_date, s.note, s.created_at,
            pay.razorpay_payment_id
       FROM partner_subscriptions s
       LEFT JOIN subscription_payments pay ON pay.id = s.payment_id
      WHERE s.user_id = ? ORDER BY s.id DESC`,
    [Number(req.params.userId)]
  );
  res.json({ status: true, data: rows });
}));

// GET /subscriptions/admin/payments   plan payments, newest first
router.get("/admin/payments", adminOnly, handle(async (req, res) => {
  const [rows] = await db.query(
    `SELECT pay.id, pay.razorpay_order_id, pay.razorpay_payment_id, pay.plan_id, pay.plan_name, pay.user_id, pay.role,
            pay.purpose, pay.amount, pay.status, pay.email, pay.mobile, pay.payer_name, pay.paid_at, pay.created_at,
            u.name AS user_name, u.businessname
       FROM subscription_payments pay
       LEFT JOIN Users u ON u.user_id = pay.user_id
      WHERE pay.status IN ('paid','used')
      ORDER BY COALESCE(pay.paid_at, pay.created_at) DESC
      LIMIT 500`
  );
  res.json({ status: true, data: rows.map((r) => ({ ...r, amount: Number(r.amount) })) });
}));

module.exports = router;
module.exports.HttpError = HttpError;
module.exports.prepareRegistration = prepareRegistration;
module.exports.finishRegistration = finishRegistration;
module.exports.restartPeriodOnApproval = restartPeriodOnApproval;
module.exports.attachAndSortBySubscription = attachAndSortBySubscription;
module.exports.attachSubscriptionSummary = attachSubscriptionSummary;
