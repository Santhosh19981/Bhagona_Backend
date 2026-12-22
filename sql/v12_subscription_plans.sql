-- v12: Subscription plans for chefs and vendors
-- The backend creates these tables on startup (src/routes/subscriptions.js); this file is for
-- reference / manual setup. Existing tables (Users etc.) are not changed.

CREATE TABLE IF NOT EXISTS subscription_plans (
  id              INT AUTO_INCREMENT PRIMARY KEY,
  name            VARCHAR(60)  NOT NULL,
  tagline         VARCHAR(160) NULL,
  applies_to      ENUM('chef','vendor','both') NOT NULL DEFAULT 'both',
  price           DECIMAL(10,2) NOT NULL DEFAULT 0,      -- 0 = free plan
  duration_months INT NULL,                              -- NULL = never expires
  priority        INT NOT NULL DEFAULT 0,                -- higher = listed first to customers
  features        TEXT NULL,                             -- JSON array of strings
  theme           VARCHAR(20) NOT NULL DEFAULT 'slate',
  is_popular      TINYINT(1) NOT NULL DEFAULT 0,
  is_active       TINYINT(1) NOT NULL DEFAULT 1,
  created_by      INT NULL,
  created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_subscription_plans_active (is_active)
);

CREATE TABLE IF NOT EXISTS subscription_payments (
  id                  INT AUTO_INCREMENT PRIMARY KEY,
  razorpay_order_id   VARCHAR(64) NOT NULL,
  razorpay_payment_id VARCHAR(64) NULL,
  razorpay_signature  VARCHAR(255) NULL,
  plan_id             INT NOT NULL,
  plan_name           VARCHAR(60) NULL,
  user_id             INT NULL,                          -- NULL until a registration completes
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
);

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
);
