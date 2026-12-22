const express = require("express");
const router = express.Router();
const db = require("../db");
const { blobSafe, proxify } = require("../lib/imageProxy");

/**
 * Chef catalog (cooking prices)
 * ----------------------------------------------------------------------------
 * Same idea as the catering vendor catalog (routes/vendor_catalog.js), but the
 * price is a COOKING charge per person, not the price of the food:
 *
 *   menu_items.cooking_price          -> Bhagona's default cooking price per person,
 *                                        set by the admin when the dish is created.
 *   chef_menu_item_mappings           -> dishes a chef cooks, with the chef's own
 *                                        price (price_override, NULL = Bhagona default).
 *
 * A chef only appears as able to cook a dish when the dish is mapped AND it has a price
 * (the chef's own or the Bhagona default).
 */

const ROLE_CHEF = 2;
const MAX_PRICE = 1000000;
const MAX_ITEMS = 5000;

// ── Tables ────────────────────────────────────────────────────────────────────
async function columnExists(table, column) {
  const [rows] = await db.query(
    `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return rows.length > 0;
}

async function ensureTables() {
  if (!(await columnExists("menu_items", "cooking_price"))) {
    await db.query("ALTER TABLE menu_items ADD COLUMN cooking_price DECIMAL(10,2) NULL AFTER price");
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS chef_menu_item_mappings (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      chef_id        INT NOT NULL,
      menu_item_id   INT NOT NULL,
      price_override DECIMAL(10,2) NULL,
      status         ENUM('active','inactive') DEFAULT 'active',
      created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at     DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_chef_menu_item (chef_id, menu_item_id),
      INDEX idx_cmim_menu_item (menu_item_id)
    )
  `);
}
const ready = ensureTables().catch((err) => console.error("chef catalog tables init failed:", err.message));

// ── Helpers ───────────────────────────────────────────────────────────────────
const toId = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const round2 = (n) => Math.round(n * 100) / 100;
const numOrNull = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

async function isChef(userId) {
  const [rows] = await db.query("SELECT 1 FROM Users WHERE user_id = ? AND role = ? LIMIT 1", [userId, ROLE_CHEF]);
  return rows.length > 0;
}

function shapeItem(row) {
  const base = numOrNull(row.base_price);
  const override = numOrNull(row.price_override);
  return {
    ...row,
    base_price: base,
    price_override: override,
    price: override !== null ? override : base,
    is_selected: Number(row.is_selected) === 1 ? 1 : 0,
  };
}

/**
 * Validates `items: [{ item_id, price_override }]`.
 * price_override: empty/null = use the Bhagona default; otherwise ₹1 – ₹10,00,000, max 2 decimals.
 */
function validateSelection(items) {
  if (!Array.isArray(items)) return { error: "items must be an array." };
  if (items.length > MAX_ITEMS) return { error: `You can select at most ${MAX_ITEMS} dishes.` };

  const errors = {};
  const seen = new Set();
  const clean = [];
  for (const raw of items) {
    const id = toId(raw && raw.item_id);
    if (!id) return { error: "Every dish needs a valid item_id." };
    if (seen.has(id)) continue;
    seen.add(id);

    let price = null;
    const p = raw.price_override;
    if (!(p === null || p === undefined || (typeof p === "string" && p.trim() === ""))) {
      const n = Number(p);
      if (!Number.isFinite(n) || n < 1) errors[id] = "Cooking price must be at least ₹1.";
      else if (n > MAX_PRICE) errors[id] = "Cooking price cannot exceed ₹10,00,000.";
      else if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) errors[id] = "Use at most 2 decimal places.";
      else price = round2(n);
    }
    clean.push({ item_id: id, price_override: price });
  }
  return { errors, items: clean };
}

router.use(async (_req, _res, next) => {
  await ready;
  next();
});

// ── GET /chef-catalog/:chefId ────────────────────────────────────────────────
// Every active platform dish with the Bhagona cooking price, plus this chef's picks and prices.
router.get("/:chefId", async (req, res) => {
  try {
    const chefId = toId(req.params.chefId);
    if (!chefId) return res.status(400).json({ status: false, message: "Invalid chef id." });
    if (!(await isChef(chefId))) return res.status(403).json({ status: false, message: "Only chefs can manage cooking prices." });

    let [rows] = await db.query(
      `SELECT mi.menu_item_id AS item_id, mi.menu_item_id, mi.name, mi.description,
              mi.cooking_price AS base_price, mi.price AS food_price,
              ${blobSafe("mi.image_url", "image_url")},
              COALESCE(mc.name, 'Other') AS category_name, ms.name AS subcategory_name,
              cm.price_override, CASE WHEN cm.id IS NULL THEN 0 ELSE 1 END AS is_selected
         FROM menu_items mi
         LEFT JOIN menu_category mc ON mc.id = mi.menu_category_id
         LEFT JOIN menu_subcategory ms ON ms.id = mi.menu_subcategory_id
         LEFT JOIN chef_menu_item_mappings cm
                ON cm.menu_item_id = mi.menu_item_id AND cm.chef_id = ? AND cm.status = 'active'
        WHERE mi.status IS NULL OR mi.status = 'active'
        ORDER BY category_name, mi.name`,
      [chefId]
    );
    rows = proxify(rows, req, { field: "image_url", idField: "menu_item_id", route: "/menu-items" });
    const items = rows.map(shapeItem);
    res.json({
      status: true,
      data: {
        items,
        selected_count: items.filter((i) => i.is_selected).length,
        custom_priced: items.filter((i) => i.is_selected && i.price_override !== null).length,
      },
    });
  } catch (err) {
    console.error("chef catalog GET error:", err);
    res.status(500).json({ status: false, message: "Database error" });
  }
});

// ── PUT /chef-catalog/:chefId ────────────────────────────────────────────────
// Body: { items: [{ item_id, price_override }] } — replaces the chef's dish list.
router.put("/:chefId", async (req, res) => {
  const chefId = toId(req.params.chefId);
  if (!chefId) return res.status(400).json({ status: false, message: "Invalid chef id." });

  const result = validateSelection(req.body && req.body.items);
  if (result.error) return res.status(400).json({ status: false, message: result.error });
  if (Object.keys(result.errors).length) {
    return res.status(400).json({ status: false, message: "Some cooking prices are invalid.", errors: result.errors });
  }

  let connection;
  try {
    if (!(await isChef(chefId))) return res.status(403).json({ status: false, message: "Only chefs can manage cooking prices." });

    const ids = result.items.map((i) => i.item_id);
    const basePrice = new Map();
    if (ids.length) {
      const [valid] = await db.query("SELECT menu_item_id AS id, cooking_price FROM menu_items WHERE menu_item_id IN (?)", [ids]);
      valid.forEach((v) => basePrice.set(Number(v.id), numOrNull(v.cooking_price)));
      const unknown = ids.filter((id) => !basePrice.has(id));
      if (unknown.length) {
        return res.status(400).json({ status: false, message: `Dishes not found: ${unknown.join(", ")}` });
      }
    }

    // A dish with no Bhagona default needs the chef's own price.
    const errors = {};
    result.items.forEach((i) => {
      if (i.price_override === null && !(basePrice.get(i.item_id) > 0)) {
        errors[i.item_id] = "Bhagona has no default for this dish. Enter your cooking price.";
      }
    });
    if (Object.keys(errors).length) {
      return res.status(400).json({ status: false, message: "Enter a cooking price for dishes without a Bhagona default.", errors });
    }

    // A price equal to the Bhagona default is stored as NULL so it keeps following the default.
    const rows = result.items.map((i) => {
      const override = i.price_override !== null && i.price_override !== basePrice.get(i.item_id) ? i.price_override : null;
      return [chefId, i.item_id, override, "active"];
    });

    connection = await db.getConnection();
    await connection.beginTransaction();
    await connection.query("DELETE FROM chef_menu_item_mappings WHERE chef_id = ?", [chefId]);
    if (rows.length) {
      await connection.query("INSERT INTO chef_menu_item_mappings (chef_id, menu_item_id, price_override, status) VALUES ?", [rows]);
    }
    await connection.commit();

    res.json({
      status: true,
      message: `${rows.length} dish${rows.length === 1 ? "" : "es"} saved with your cooking prices.`,
      data: { selected_count: rows.length, custom_priced: rows.filter((r) => r[2] !== null).length },
    });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    console.error("chef catalog PUT error:", err);
    res.status(500).json({ status: false, message: "Database error" });
  } finally {
    if (connection) connection.release();
  }
});

/**
 * Prices a customer's selected menu for each chef (cooking charge per person).
 * Same shape as vendor_catalog.priceMenuForVendors so the customer app treats both alike.
 * Returns Map<chefId, { configured, offered_count, total_count, per_plate_total, missing:[names], items:[{menu_item_id, price, base_price}] }>
 */
async function priceMenuForChefs(chefIds, menuItemIds) {
  const result = new Map();
  if (!chefIds.length || !menuItemIds.length) return result;
  await ready;

  const [menu] = await db.query("SELECT menu_item_id, name, cooking_price FROM menu_items WHERE menu_item_id IN (?)", [menuItemIds]);
  const [maps] = await db.query(
    `SELECT chef_id, menu_item_id, price_override
       FROM chef_menu_item_mappings
      WHERE chef_id IN (?) AND status = 'active'`,
    [chefIds]
  );

  const byChef = new Map();
  for (const m of maps) {
    const cid = Number(m.chef_id);
    if (!byChef.has(cid)) byChef.set(cid, new Map());
    byChef.get(cid).set(Number(m.menu_item_id), numOrNull(m.price_override));
  }

  for (const cid of chefIds) {
    const picks = byChef.get(cid);
    const configured = !!picks;
    const items = [];
    const missing = [];
    for (const mi of menu) {
      const id = Number(mi.menu_item_id);
      const base = numOrNull(mi.cooking_price);
      const override = configured && picks.has(id) ? picks.get(id) : null;
      const price = override !== null ? override : base;
      if (!configured || !picks.has(id) || !(price > 0)) {
        missing.push(mi.name);
        continue;
      }
      items.push({ menu_item_id: id, base_price: base || 0, price });
    }
    result.set(cid, {
      configured,
      offered_count: items.length,
      total_count: menu.length,
      per_plate_total: round2(items.reduce((s, i) => s + i.price, 0)),
      missing,
      items,
    });
  }
  return result;
}

module.exports = router;
module.exports.priceMenuForChefs = priceMenuForChefs;
module.exports.ready = ready;
