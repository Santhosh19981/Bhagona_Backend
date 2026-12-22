/**
 * Home page hero banners (the big slider at the top of the customer home page).
 *
 * Admin manages them in the admin panel (Hero Banners page): create, edit, delete,
 * show/hide and display order. The customer home page reads GET /hero-banners and
 * renders one slide per active banner, in display order.
 *
 * Every text field is optional: a banner can be just an image.
 *
 * Images are stored as base64 data URIs (same as menu items) and served through the
 * cached image proxy, so list responses stay small.
 *   desktop image -> /hero-banners/image/:id
 *   mobile image  -> /hero-banners/m/image/:id
 * Images may also be plain paths/URLs (e.g. "assets/Sliders/Slider1.png" for the
 * built-in slides seeded on first run).
 */
const express = require("express");
const router = express.Router();
const multer = require("multer");
const pool = require("../db");
const { cleanRequest } = require("../lib/validation");
const { serveImage, blobSafe, proxify } = require("../lib/imageProxy");

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(png|jpe?g|webp|gif|avif)$/i.test(file.mimetype)) return cb(null, true);
    const err = new Error("Only PNG, JPG, WEBP, GIF or AVIF images are allowed.");
    err.status = 400;
    cb(err);
  },
});
const imageFields = upload.fields([
  { name: "desktop_image", maxCount: 1 },
  { name: "mobile_image", maxCount: 1 },
]);

/** Runs multer and turns its errors (too large, wrong type) into a 400 JSON reply. */
function handleUpload(req, res, next) {
  imageFields(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE" ? "Each image must be 5 MB or smaller." : err.message || "Upload failed.";
    res.status(400).json({ status: false, message });
  });
}

const ACCENTS = ["amber", "orange", "rose", "emerald", "cyan", "violet"];
const POSITIONS = ["center", "top", "15", "20", "30", "bottom"];
const FEATURE_STYLES = ["cards", "chips"];
const MAX_FEATURES = 10;

// ---------------------------------------------------------------------------
// Table + first-run seed (the 6 slides that used to be hard-coded on the home page)
// ---------------------------------------------------------------------------
const f = (icon, text, link = "") => ({ icon, text, link });
const SEED = [
  {
    badge_text: "One Platform • 6 Core Event Services",
    title: "Everything For Your",
    highlight_text: "Grand Celebration",
    description: "Book verified master chefs, authentic live catering, floral mandap decor, AC banquet halls, wedding photographers & bridal makeup artists in one tap.",
    feature_style: "chips",
    features: [
      f("", "👨‍🍳 Master Chefs", "/chef-selection"), f("", "🍽️ Royal Catering", "/services"),
      f("", "🌸 Mandap Decor", "/services"), f("", "📷 Photographers", "/services"),
      f("", "🏛️ Function Halls", "/services"), f("", "💄 Makeup Artists", "/services"),
      f("", "🍗 Poultry & Meat", "/services"), f("", "🥦 Fresh Vegetables", "/services"),
      f("", "🛒 Wholesale Kirana", "/services"), f("", "🚗 Luxury Cars", "/services"),
    ],
    primary_cta_text: "Explore All Services", primary_cta_link: "/services",
    secondary_cta_text: "View Events", secondary_cta_link: "/events",
    image_position: "center", accent: "amber",
  },
  {
    badge_text: "Authentic Tastes • Master Chefs",
    title: "Royal Feasts Crafted in",
    highlight_text: "Traditional Bhagona",
    description: "From intimate family celebrations to grand 10,000+ guest wedding banquets. Fresh handpicked ingredients, verified cooks & pure culinary excellence.",
    feature_style: "cards",
    features: [
      f("bi-fire", "Live Catering Counters"), f("bi-patch-check-fill", "500+ Verified Cooks"),
      f("bi-shield-check", "100% Purity & Hygiene"), f("bi-people-fill", "Custom Menus Any Gathering"),
    ],
    primary_cta_text: "Hire Master Chefs", primary_cta_link: "/chef-selection",
    secondary_cta_text: "Browse Catering", secondary_cta_link: "/services",
    image_position: "15", accent: "orange",
  },
  {
    badge_text: "Venues • Mandap Decor • Photography",
    title: "Dream Venues, Decor &",
    highlight_text: "Cinematic Memories",
    description: "Marriages, Engagements, Birthdays & Milestones. Handpicked banquet venues, breathtaking floral themes, and award-winning cinematographers.",
    feature_style: "cards",
    features: [
      f("bi-flower1", "Grand Mandap & Decor"), f("bi-camera-reels-fill", "Cinematography & Shoots"),
      f("bi-building", "AC Banquets & Lawns"), f("bi-star-fill", "⭐️ 4.9/5 Rated Vendors"),
    ],
    primary_cta_text: "Plan Your Event", primary_cta_link: "/events",
    secondary_cta_text: "Browse Venues", secondary_cta_link: "/services",
    image_position: "center", accent: "amber",
  },
  {
    badge_text: "Bridal Makeover • Mehndi • Styling",
    title: "Flawless Bridal Makeover &",
    highlight_text: "Event Glamour",
    description: "Certified bridal makeup artists, luxury HD makeover, intricate mehndi design, and pre-wedding styling delivered right to your venue.",
    feature_style: "cards",
    features: [
      f("bi-stars", "Certified Bridal Artists"), f("bi-brush-fill", "HD Makeover & Styling"),
      f("bi-flower2", "Intricate Bridal Mehndi"), f("bi-house-heart", "On-Venue VIP Service"),
    ],
    primary_cta_text: "Book Makeup Artists", primary_cta_link: "/services",
    secondary_cta_text: "Browse Services", secondary_cta_link: "/services",
    image_position: "15", accent: "rose",
  },
  {
    badge_text: "Poultry • Farm Produce • Wholesale Kirana",
    title: "Farm-Fresh Poultry, Meat &",
    highlight_text: "Wholesale Groceries",
    description: "Direct farm-to-venue wholesale supplies for caterers, chefs & grand celebrations. Fresh chicken, mutton, seafood, mandi vegetables & pure bulk spices.",
    feature_style: "cards",
    features: [
      f("bi-egg-fried", "Fresh Poultry, Meat & Eggs"), f("bi-basket3-fill", "Mandi-Fresh Vegetables"),
      f("bi-cart-check-fill", "Wholesale Kirana & Spices"), f("bi-truck", "Direct-to-Venue Delivery"),
    ],
    primary_cta_text: "Order Wholesale Supplies", primary_cta_link: "/services",
    secondary_cta_text: "Book Chefs", secondary_cta_link: "/chef-selection",
    image_position: "20", accent: "emerald",
  },
  {
    badge_text: "Luxury Travel • Guest Transport • Invitations",
    title: "Royal Wedding Convoy &",
    highlight_text: "Bespoke Invitations",
    description: "Arrive in grandeur with floral-decorated luxury cars, VIP convoys, and AC guest shuttle buses. Complement your occasion with custom royal digital & print cards.",
    feature_style: "cards",
    features: [
      f("bi-car-front-fill", "Decorated Luxury Cars"), f("bi-bus-front-fill", "AC Guest Shuttles & Buses"),
      f("bi-envelope-paper-heart-fill", "Designer Digital & Print Invites"), f("bi-clock-history", "100% On-Time VIP Service"),
    ],
    primary_cta_text: "Book Transportation", primary_cta_link: "/services",
    secondary_cta_text: "Browse All Services", secondary_cta_link: "/services",
    image_position: "20", accent: "cyan",
  },
];

async function ensureTable() {
  const [existing] = await pool.query("SHOW TABLES LIKE 'hero_banners'");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hero_banners (
      id INT AUTO_INCREMENT PRIMARY KEY,
      badge_text VARCHAR(120) NULL,
      title VARCHAR(160) NOT NULL,
      highlight_text VARCHAR(120) NULL,
      description VARCHAR(500) NULL,
      features TEXT NULL,
      feature_style VARCHAR(10) NOT NULL DEFAULT 'cards',
      primary_cta_text VARCHAR(60) NULL,
      primary_cta_link VARCHAR(255) NULL,
      secondary_cta_text VARCHAR(60) NULL,
      secondary_cta_link VARCHAR(255) NULL,
      desktop_image LONGTEXT NULL,
      mobile_image LONGTEXT NULL,
      image_position VARCHAR(10) NOT NULL DEFAULT 'center',
      accent VARCHAR(12) NOT NULL DEFAULT 'amber',
      display_order INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_hero_order (is_active, display_order)
    )
  `);
  if (existing.length) return; // only seed when the table is brand new
  for (let i = 0; i < SEED.length; i++) {
    const s = SEED[i];
    await pool.query(
      `INSERT INTO hero_banners (badge_text, title, highlight_text, description, features, feature_style,
        primary_cta_text, primary_cta_link, secondary_cta_text, secondary_cta_link,
        desktop_image, mobile_image, image_position, accent, display_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [s.badge_text, s.title, s.highlight_text, s.description, JSON.stringify(s.features), s.feature_style,
        s.primary_cta_text, s.primary_cta_link, s.secondary_cta_text, s.secondary_cta_link,
        `assets/Sliders/Slider${i + 1}.png`, `assets/Mobile-Sliders/Mobile-Slider-${i + 1}.png`,
        s.image_position, s.accent, i + 1]
    );
  }
  console.log(`✅ hero_banners created and seeded with ${SEED.length} slides`);
}
const ready = ensureTable().catch((err) => console.error("hero_banners init failed:", err.message));
router.use(async (_req, _res, next) => { await ready; next(); });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const LIST_COLUMNS = `id, badge_text, title, highlight_text, description, features, feature_style,
  primary_cta_text, primary_cta_link, secondary_cta_text, secondary_cta_link,
  ${blobSafe("desktop_image", "desktop_image")}, ${blobSafe("mobile_image", "mobile_image")},
  image_position, accent, display_order, is_active, created_at, updated_at`;

function parseFeatures(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function present(rows, req) {
  proxify(rows, req, { field: "desktop_image", idField: "id", route: "/hero-banners", displayField: null });
  proxify(rows, req, { field: "mobile_image", idField: "id", route: "/hero-banners/m", displayField: null });
  for (const r of rows) {
    r.features = parseFeatures(r.features);
    r.is_active = Number(r.is_active) ? 1 : 0;
  }
  return rows;
}

/** Only the admin (role 4) may change banners. Same actor convention as /discounts. */
function requireAdmin(req, res, next) {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  if (Number(src.actor_role) !== 4 || !Number(src.actor_id)) {
    return res.status(403).json({ status: false, message: "Only the Bhagona admin can manage hero banners." });
  }
  next();
}

const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
const isLink = (v) => v === "" || /^\/[^\s]*$/.test(v) || /^https?:\/\/[^\s]+$/i.test(v);

/** Validates the text fields of a create/update request. Returns { data } or { error }. */
function readFields(body) {
  const data = {
    badge_text: str(body.badge_text),
    title: str(body.title),
    highlight_text: str(body.highlight_text),
    description: str(body.description),
    feature_style: FEATURE_STYLES.includes(str(body.feature_style)) ? str(body.feature_style) : "cards",
    primary_cta_text: str(body.primary_cta_text),
    primary_cta_link: str(body.primary_cta_link),
    secondary_cta_text: str(body.secondary_cta_text),
    secondary_cta_link: str(body.secondary_cta_link),
    image_position: POSITIONS.includes(str(body.image_position)) ? str(body.image_position) : "center",
    accent: ACCENTS.includes(str(body.accent)) ? str(body.accent) : "amber",
    is_active: str(body.is_active) === "0" || body.is_active === false ? 0 : 1,
  };
  const limits = { badge_text: 120, title: 160, highlight_text: 120, description: 500, primary_cta_text: 60, secondary_cta_text: 60 };
  for (const [k, max] of Object.entries(limits)) {
    if (data[k].length > max) return { error: `${k.replace(/_/g, " ")} must be ${max} characters or fewer.` };
  }
  for (const k of ["primary_cta_link", "secondary_cta_link"]) {
    if (!isLink(data[k])) return { error: "Button links must start with / (a page on the site) or http(s)://." };
  }
  if (data.primary_cta_text && !data.primary_cta_link) return { error: "Add a link for the main button." };
  if (data.secondary_cta_text && !data.secondary_cta_link) return { error: "Add a link for the second button." };

  const features = [];
  for (const raw of parseFeatures(body.features)) {
    const text = str(raw && raw.text);
    if (!text) continue;
    const icon = str(raw.icon);
    const link = str(raw.link);
    if (text.length > 40) return { error: `Highlight "${text.slice(0, 20)}…" must be 40 characters or fewer.` };
    if (icon && !/^bi-[a-z0-9-]{1,40}$/.test(icon)) return { error: `"${icon}" is not a valid icon.` };
    if (!isLink(link)) return { error: `Link for "${text}" must start with / or http(s)://.` };
    features.push({ icon, text, link });
  }
  if (features.length > MAX_FEATURES) return { error: `Add at most ${MAX_FEATURES} highlights.` };
  data.features = JSON.stringify(features);

  const order = Number(body.display_order);
  data.display_order = Number.isInteger(order) && order > 0 ? order : null;
  return { data };
}

const toDataUri = (file) => `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;

/** Moves banner `id` to position `pos` (1-based; null = keep/append) and renumbers all 1..n. */
async function placeAt(conn, id, pos) {
  const [rows] = await conn.query("SELECT id FROM hero_banners ORDER BY display_order ASC, id ASC");
  const ids = rows.map((r) => r.id).filter((x) => x !== id);
  let index = pos ? Math.min(Math.max(pos - 1, 0), ids.length) : rows.findIndex((r) => r.id === id);
  if (index < 0) index = ids.length;
  if (id) ids.splice(index, 0, id);
  for (let i = 0; i < ids.length; i++) {
    await conn.query("UPDATE hero_banners SET display_order = ? WHERE id = ? AND display_order <> ?", [i + 1, ids[i], i + 1]);
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
router.get("/image/:id", serveImage({ table: "hero_banners", column: "desktop_image", idColumn: "id", label: "Hero banner image" }));
router.get("/m/image/:id", serveImage({ table: "hero_banners", column: "mobile_image", idColumn: "id", label: "Hero banner mobile image" }));

// Public: active banners in display order (customer home page).
router.get("/", async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT ${LIST_COLUMNS} FROM hero_banners WHERE is_active = 1 ORDER BY display_order ASC, id ASC`
    );
    res.json({ status: true, data: present(rows, req) });
  } catch (err) {
    console.error("hero banners list error:", err);
    res.status(500).json({ status: false, message: "Could not load banners." });
  }
});

// Admin: every banner, including hidden ones.
router.get("/all", async (req, res) => {
  try {
    const [rows] = await pool.query(`SELECT ${LIST_COLUMNS} FROM hero_banners ORDER BY display_order ASC, id ASC`);
    res.json({ status: true, data: present(rows, req) });
  } catch (err) {
    console.error("hero banners admin list error:", err);
    res.status(500).json({ status: false, message: "Could not load banners." });
  }
});

// Admin: save a new order. Body: { ids: [3, 1, 2, ...] }
router.put("/reorder", requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!ids.length) return res.status(400).json({ status: false, message: "Send the banner ids in their new order." });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query("SELECT id FROM hero_banners ORDER BY display_order ASC, id ASC");
    const known = new Set(rows.map((r) => r.id));
    const ordered = [...new Set(ids.filter((id) => known.has(id)))];
    for (const r of rows) if (!ordered.includes(r.id)) ordered.push(r.id); // keep any not sent at the end
    for (let i = 0; i < ordered.length; i++) {
      await conn.query("UPDATE hero_banners SET display_order = ? WHERE id = ?", [i + 1, ordered[i]]);
    }
    await conn.commit();
    res.json({ status: true, message: "Display order saved." });
  } catch (err) {
    await conn.rollback();
    console.error("hero banners reorder error:", err);
    res.status(500).json({ status: false, message: "Could not save the order." });
  } finally {
    conn.release();
  }
});

// Admin: create. Multipart with desktop_image (required) and mobile_image (optional).
router.post("/", handleUpload, cleanRequest, requireAdmin, async (req, res) => {
  const { data, error } = readFields(req.body);
  if (error) return res.status(400).json({ status: false, message: error });
  const desktop = req.files?.desktop_image?.[0];
  const mobile = req.files?.mobile_image?.[0];
  if (!desktop) return res.status(400).json({ status: false, message: "Upload a desktop banner image." });

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query(
      `INSERT INTO hero_banners (badge_text, title, highlight_text, description, features, feature_style,
        primary_cta_text, primary_cta_link, secondary_cta_text, secondary_cta_link,
        desktop_image, mobile_image, image_position, accent, display_order, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 999999, ?)`,
      [data.badge_text || null, data.title, data.highlight_text || null, data.description || null, data.features, data.feature_style,
        data.primary_cta_text || null, data.primary_cta_link || null, data.secondary_cta_text || null, data.secondary_cta_link || null,
        toDataUri(desktop), mobile ? toDataUri(mobile) : null, data.image_position, data.accent, data.is_active]
    );
    await placeAt(conn, result.insertId, data.display_order);
    await conn.commit();
    res.json({ status: true, message: "Banner created.", id: result.insertId });
  } catch (err) {
    await conn.rollback();
    console.error("hero banner create error:", err);
    res.status(500).json({ status: false, message: "Could not create the banner." });
  } finally {
    conn.release();
  }
});

// Admin: update. New files replace the images; remove_mobile_image=1 clears the mobile image.
router.put("/:id", handleUpload, cleanRequest, requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ status: false, message: "Banner not found." });
  const { data, error } = readFields(req.body);
  if (error) return res.status(400).json({ status: false, message: error });
  const desktop = req.files?.desktop_image?.[0];
  const mobile = req.files?.mobile_image?.[0];

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [found] = await conn.query("SELECT id FROM hero_banners WHERE id = ? FOR UPDATE", [id]);
    if (!found.length) {
      await conn.rollback();
      return res.status(404).json({ status: false, message: "Banner not found." });
    }
    const sets = [
      "badge_text = ?", "title = ?", "highlight_text = ?", "description = ?", "features = ?", "feature_style = ?",
      "primary_cta_text = ?", "primary_cta_link = ?", "secondary_cta_text = ?", "secondary_cta_link = ?",
      "image_position = ?", "accent = ?", "is_active = ?",
    ];
    const params = [data.badge_text || null, data.title, data.highlight_text || null, data.description || null, data.features, data.feature_style,
      data.primary_cta_text || null, data.primary_cta_link || null, data.secondary_cta_text || null, data.secondary_cta_link || null,
      data.image_position, data.accent, data.is_active];
    if (desktop) { sets.push("desktop_image = ?"); params.push(toDataUri(desktop)); }
    if (mobile) { sets.push("mobile_image = ?"); params.push(toDataUri(mobile)); }
    else if (str(req.body.remove_mobile_image) === "1") sets.push("mobile_image = NULL");
    params.push(id);
    await conn.query(`UPDATE hero_banners SET ${sets.join(", ")} WHERE id = ?`, params);
    if (data.display_order) await placeAt(conn, id, data.display_order);
    await conn.commit();
    res.json({ status: true, message: "Banner updated." });
  } catch (err) {
    await conn.rollback();
    console.error("hero banner update error:", err);
    res.status(500).json({ status: false, message: "Could not update the banner." });
  } finally {
    conn.release();
  }
});

// Admin: show / hide. Body: { is_active: 0 | 1 }
router.patch("/:id/status", requireAdmin, async (req, res) => {
  try {
    const next = Number(req.body.is_active) ? 1 : 0;
    const [result] = await pool.query("UPDATE hero_banners SET is_active = ? WHERE id = ?", [next, req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ status: false, message: "Banner not found." });
    res.json({ status: true, message: next ? "Banner is live on the home page." : "Banner hidden from the home page." });
  } catch (err) {
    console.error("hero banner status error:", err);
    res.status(500).json({ status: false, message: "Could not change the banner status." });
  }
});

// Admin: delete, then close the gap in the order.
router.delete("/:id", requireAdmin, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.query("DELETE FROM hero_banners WHERE id = ?", [req.params.id]);
    if (!result.affectedRows) {
      await conn.rollback();
      return res.status(404).json({ status: false, message: "Banner not found." });
    }
    await placeAt(conn, null, null);
    await conn.commit();
    res.json({ status: true, message: "Banner deleted." });
  } catch (err) {
    await conn.rollback();
    console.error("hero banner delete error:", err);
    res.status(500).json({ status: false, message: "Could not delete the banner." });
  } finally {
    conn.release();
  }
});

module.exports = router;
module.exports.ready = ready;
