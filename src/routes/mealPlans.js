/**
 * Meal Plans: multi-day event menus.
 *
 * Admin config
 *   meal_slots           Tiffin / Lunch / Snacks / Dinner ... (time window, icon, order)
 *   meal_slot_courses    which dish groups (Biryanies, Tiffins ...) a slot offers
 *   meal_combos          ready-made sets of slots ("Tiffin + Meals", "Only Snacks" ...)
 *   meal_combo_slots
 *
 * Customer order (one booking, many days, many meals per day)
 *   booking_meal_days    (booking_id, event_date)
 *   booking_meal_slots   (day, slot, veg / non-veg guests for that meal)
 *   booking_meal_items   (slot, menu item, price at order time)
 *
 * Dish groups ("courses") live in menu_subcategory on QA/production and in menu_category on
 * some older databases (the two tables are swapped there). getCourseLevel() detects which table
 * holds the Veg / Non-Veg split and treats the other one as the courses, so this works on both.
 */
const express = require("express");
const router = express.Router();
const pool = require("../db");

const MAX_DAYS = 15;
const MAX_GUESTS = 10000;

// ───────────────────────────── schema ─────────────────────────────
let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS meal_slots (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          name        VARCHAR(100) NOT NULL,
          short_name  VARCHAR(40)  NOT NULL,
          icon        VARCHAR(40)  DEFAULT 'sun',
          start_time  TIME NULL,
          end_time    TIME NULL,
          sort_order  INT  DEFAULT 0,
          status      VARCHAR(20) DEFAULT 'active',
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS meal_slot_courses (
          id         INT AUTO_INCREMENT PRIMARY KEY,
          slot_id    INT NOT NULL,
          course_id  INT NOT NULL,
          UNIQUE KEY uq_slot_course (slot_id, course_id),
          CONSTRAINT fk_msc_slot FOREIGN KEY (slot_id) REFERENCES meal_slots(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS meal_combos (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          name        VARCHAR(100) NOT NULL,
          description VARCHAR(255) NULL,
          sort_order  INT DEFAULT 0,
          status      VARCHAR(20) DEFAULT 'active',
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS meal_combo_slots (
          combo_id INT NOT NULL,
          slot_id  INT NOT NULL,
          PRIMARY KEY (combo_id, slot_id),
          CONSTRAINT fk_mcs_combo FOREIGN KEY (combo_id) REFERENCES meal_combos(id) ON DELETE CASCADE,
          CONSTRAINT fk_mcs_slot  FOREIGN KEY (slot_id)  REFERENCES meal_slots(id)  ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS booking_meal_days (
          id          INT AUTO_INCREMENT PRIMARY KEY,
          booking_id  INT NOT NULL,
          event_date  DATE NOT NULL,
          day_number  INT NOT NULL,
          created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          KEY idx_bmd_booking (booking_id),
          CONSTRAINT fk_bmd_booking FOREIGN KEY (booking_id) REFERENCES bookings(booking_id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS booking_meal_slots (
          id              INT AUTO_INCREMENT PRIMARY KEY,
          booking_day_id  INT NOT NULL,
          meal_slot_id    INT NULL,
          slot_name       VARCHAR(100) NOT NULL,
          sort_order      INT DEFAULT 0,
          veg_guests      INT DEFAULT 0,
          non_veg_guests  INT DEFAULT 0,
          CONSTRAINT fk_bms_day FOREIGN KEY (booking_day_id) REFERENCES booking_meal_days(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS booking_meal_items (
          id                INT AUTO_INCREMENT PRIMARY KEY,
          booking_slot_id   INT NOT NULL,
          menu_item_id      INT NULL,
          item_name         VARCHAR(255) NULL,
          price             DECIMAL(10,2) NOT NULL DEFAULT 0,
          CONSTRAINT fk_bmi_slot FOREIGN KEY (booking_slot_id) REFERENCES booking_meal_slots(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      await seedDefaults();
    })().catch(err => { schemaReady = null; throw err; });
  }
  return schemaReady;
}
ensureSchema().catch(err => console.error("❌ meal plan schema:", err.message));

/** First run only: create the four standard slots and common combos so the feature works out of the box. */
async function seedDefaults() {
  const [[{ n }]] = await pool.query("SELECT COUNT(*) n FROM meal_slots");
  if (n > 0) return;
  const { table } = await getCourseLevel();
  const [courses] = await pool.query(`SELECT id, name FROM ${table}`);
  const idsFor = (...names) => courses
    .filter(c => names.some(nm => (c.name || "").trim().toLowerCase().startsWith(nm)))
    .map(c => c.id);

  const slots = [
    ["Tiffin / Breakfast", "Tiffin", "sunrise", "07:00", "10:00", idsFor("tiffin", "beverage")],
    ["Lunch / Meals", "Lunch", "sun", "12:30", "15:00", idsFor("meal", "biryan", "curr", "starter", "dessert", "soup")],
    ["Evening Snacks", "Snacks", "sunset", "16:30", "18:30", idsFor("snack", "beverage")],
    ["Dinner", "Dinner", "moon", "19:30", "22:30", idsFor("biryan", "curr", "starter", "dessert", "soup")],
  ];
  const slotIds = {};
  for (let i = 0; i < slots.length; i++) {
    const [name, short, icon, st, et, cids] = slots[i];
    const [r] = await pool.query(
      "INSERT INTO meal_slots (name, short_name, icon, start_time, end_time, sort_order) VALUES (?,?,?,?,?,?)",
      [name, short, icon, st, et, i + 1]);
    slotIds[short] = r.insertId;
    for (const cid of cids) await pool.query("INSERT IGNORE INTO meal_slot_courses (slot_id, course_id) VALUES (?,?)", [r.insertId, cid]);
  }
  const combos = [
    ["Full Day", "Tiffin, lunch, snacks and dinner", ["Tiffin", "Lunch", "Snacks", "Dinner"]],
    ["Tiffin + Lunch", "Morning tiffin and afternoon meals", ["Tiffin", "Lunch"]],
    ["Tiffin + Dinner", "Morning tiffin and dinner", ["Tiffin", "Dinner"]],
    ["Lunch + Dinner", "Afternoon meals and dinner", ["Lunch", "Dinner"]],
    ["Only Snacks", "Evening snacks and beverages", ["Snacks"]],
    ["Snacks + Dinner", "Evening snacks followed by dinner", ["Snacks", "Dinner"]],
  ];
  for (let i = 0; i < combos.length; i++) {
    const [name, desc, shorts] = combos[i];
    const [r] = await pool.query("INSERT INTO meal_combos (name, description, sort_order) VALUES (?,?,?)", [name, desc, i + 1]);
    for (const s of shorts) await pool.query("INSERT INTO meal_combo_slots (combo_id, slot_id) VALUES (?,?)", [r.insertId, slotIds[s]]);
  }
  console.log("🍽️  Meal plans: seeded default slots and combos");
}

// ───────────────────────────── helpers ─────────────────────────────
let courseLevelCache = null;
/** Which table holds the dish groups. The other one is the Veg / Non-Veg split. */
async function getCourseLevel() {
  if (courseLevelCache && Date.now() - courseLevelCache.at < 5 * 60 * 1000) return courseLevelCache;
  const [cats] = await pool.query("SELECT name FROM menu_category");
  const [subs] = await pool.query("SELECT name FROM menu_subcategory");
  const vegHits = rows => rows.filter(r => /veg/i.test(r.name || "")).length;
  // QA / production: diet = menu_category, courses = menu_subcategory (default on a tie)
  const coursesInCategory = vegHits(subs) > vegHits(cats);
  courseLevelCache = coursesInCategory
    ? { level: "category", table: "menu_category", itemField: "menu_category_id", dietItemField: "menu_subcategory_id", route: "/menu-categories", at: Date.now() }
    : { level: "subcategory", table: "menu_subcategory", itemField: "menu_subcategory_id", dietItemField: "menu_category_id", route: "/menu-subcategories", at: Date.now() };
  return courseLevelCache;
}

const toInt = v => { const n = Number(v); return Number.isInteger(n) ? n : null; };
const cleanTime = v => (typeof v === "string" && /^\d{1,2}:\d{2}(:\d{2})?$/.test(v.trim()) ? v.trim() : null);
const fail = (res, code, message) => res.status(code).json({ status: false, message });

async function loadSlots({ includeInactive }) {
  const [slots] = await pool.query(
    `SELECT id, name, short_name, icon, TIME_FORMAT(start_time,'%H:%i') start_time, TIME_FORMAT(end_time,'%H:%i') end_time, sort_order, status
     FROM meal_slots ${includeInactive ? "" : "WHERE status = 'active'"} ORDER BY sort_order, id`);
  const [maps] = await pool.query("SELECT slot_id, course_id FROM meal_slot_courses");
  return slots.map(s => ({ ...s, course_ids: maps.filter(m => m.slot_id === s.id).map(m => m.course_id) }));
}

async function loadCombos({ includeInactive, activeSlotIds }) {
  const [combos] = await pool.query(
    `SELECT id, name, description, sort_order, status FROM meal_combos ${includeInactive ? "" : "WHERE status = 'active'"} ORDER BY sort_order, id`);
  const [maps] = await pool.query("SELECT combo_id, slot_id FROM meal_combo_slots");
  return combos
    .map(c => ({
      ...c,
      slot_ids: maps.filter(m => m.combo_id === c.id).map(m => m.slot_id)
        .filter(id => !activeSlotIds || activeSlotIds.includes(id)),
    }))
    // Customers never see a combo that no longer has any (active) slot in it
    .filter(c => includeInactive || c.slot_ids.length);
}

router.use(async (req, res, next) => {
  try { await ensureSchema(); next(); }
  catch (err) { console.error("❌ meal plan schema:", err); fail(res, 500, "Meal plan tables are not available: " + err.message); }
});

// ───────────────────────────── customer ─────────────────────────────

/** GET /meal-plans/catalog: everything the customer planner needs in one call. */
router.get("/catalog", async (req, res) => {
  try {
    const lvl = await getCourseLevel();
    const slots = await loadSlots({ includeInactive: false });
    const combos = await loadCombos({ includeInactive: false, activeSlotIds: slots.map(s => s.id) });
    const [courses] = await pool.query(`SELECT id, name, status FROM ${lvl.table} WHERE status IS NULL OR status = 'active' ORDER BY id`);
    courses.forEach(c => { c.image = `${req.protocol}://${req.get("host")}${lvl.route}/image/${c.id}`; });
    const dietTable = lvl.table === "menu_category" ? "menu_subcategory" : "menu_category";
    const [dietRows] = await pool.query(`SELECT id, name FROM ${dietTable} ORDER BY id`);
    const diets = dietRows.map(d => ({ id: d.id, name: d.name, type: /non[\s-]*veg/i.test(d.name) ? "nonveg" : (/veg/i.test(d.name) ? "veg" : null) }));
    res.json({
      status: true,
      data: {
        max_days: MAX_DAYS,
        course_level: lvl.level,
        course_field: lvl.itemField,
        diet_field: lvl.dietItemField,
        slots, combos, courses, diets,
      },
    });
  } catch (err) {
    console.error("❌ GET meal-plans/catalog:", err);
    fail(res, 500, err.message);
  }
});

/**
 * POST /meal-plans/booking/:bookingId : save the customer's whole plan in one transaction.
 * body: { days: [{ date, slots: [{ slot_id, slot_name, veg_guests, non_veg_guests, items: [{ menu_item_id, name, price }] }] }] }
 * Also writes one booking_menu_items row per dish (quantity = total servings) so existing
 * order screens keep working, and sets orders.order_value to the food subtotal.
 */
router.post("/booking/:bookingId", async (req, res) => {
  const bookingId = toInt(req.params.bookingId);
  const days = Array.isArray(req.body?.days) ? req.body.days : null;
  if (!bookingId) return fail(res, 400, "Invalid booking id");
  if (!days || !days.length) return fail(res, 400, "At least one day is required");
  if (days.length > MAX_DAYS) return fail(res, 400, `A booking can cover at most ${MAX_DAYS} days`);

  // Validate everything before touching the database
  const servings = new Map(); // menu_item_id -> { qty, price, name }
  let subtotal = 0;
  for (const d of days) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d?.date || "")) return fail(res, 400, "Every day needs a date (YYYY-MM-DD)");
    if (!Array.isArray(d.slots) || !d.slots.length) return fail(res, 400, `${d.date}: choose at least one meal`);
    for (const s of d.slots) {
      const veg = toInt(s.veg_guests) ?? 0, nonVeg = toInt(s.non_veg_guests) ?? 0;
      if (veg < 0 || nonVeg < 0 || veg + nonVeg > MAX_GUESTS) return fail(res, 400, `${d.date} ${s.slot_name}: invalid guest count`);
      if (veg + nonVeg === 0) return fail(res, 400, `${d.date} ${s.slot_name}: add at least one guest`);
      if (!Array.isArray(s.items) || !s.items.length) return fail(res, 400, `${d.date} ${s.slot_name}: add at least one dish`);
      for (const it of s.items) {
        const id = toInt(it.menu_item_id), price = Number(it.price) || 0;
        if (!id) return fail(res, 400, "Invalid menu item");
        const cur = servings.get(id) || { qty: 0, price, name: it.name || null };
        cur.qty += veg + nonVeg;
        servings.set(id, cur);
        subtotal += price * (veg + nonVeg);
      }
    }
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[booking]] = await conn.query("SELECT booking_id FROM bookings WHERE booking_id = ? FOR UPDATE", [bookingId]);
    if (!booking) { await conn.rollback(); return fail(res, 404, "Booking not found"); }

    // Saving again replaces the previous plan
    await conn.query("DELETE FROM booking_meal_days WHERE booking_id = ?", [bookingId]);
    await conn.query("DELETE FROM booking_menu_items WHERE booking_id = ? AND service_item_id IS NULL", [bookingId]);

    const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
    let maxGuests = 0, maxVeg = 0, maxNonVeg = 0;
    for (let i = 0; i < sorted.length; i++) {
      const d = sorted[i];
      const [dr] = await conn.query("INSERT INTO booking_meal_days (booking_id, event_date, day_number) VALUES (?,?,?)", [bookingId, d.date, i + 1]);
      for (let j = 0; j < d.slots.length; j++) {
        const s = d.slots[j];
        const veg = toInt(s.veg_guests) ?? 0, nonVeg = toInt(s.non_veg_guests) ?? 0;
        maxGuests = Math.max(maxGuests, veg + nonVeg); maxVeg = Math.max(maxVeg, veg); maxNonVeg = Math.max(maxNonVeg, nonVeg);
        const [sr] = await conn.query(
          "INSERT INTO booking_meal_slots (booking_day_id, meal_slot_id, slot_name, sort_order, veg_guests, non_veg_guests) VALUES (?,?,?,?,?,?)",
          [dr.insertId, toInt(s.slot_id), String(s.slot_name || "Meal").slice(0, 100), j + 1, veg, nonVeg]);
        const rows = s.items.map(it => [sr.insertId, toInt(it.menu_item_id), it.name ? String(it.name).slice(0, 255) : null, Number(it.price) || 0]);
        await conn.query("INSERT INTO booking_meal_items (booking_slot_id, menu_item_id, item_name, price) VALUES ?", [rows]);
      }
    }

    const itemRows = [...servings.entries()].map(([id, v]) => [bookingId, id, v.qty, v.price, v.name]);
    await conn.query("INSERT INTO booking_menu_items (booking_id, menu_item_id, quantity, price, item_name) VALUES ?", [itemRows]);

    await conn.query(
      "UPDATE bookings SET event_date = ?, total_members = ?, veg_guests = ?, non_veg_guests = ? WHERE booking_id = ?",
      [sorted[0].date, maxGuests, maxVeg, maxNonVeg, bookingId]);
    await conn.query("UPDATE orders SET order_value = ?, members = ?, updated_at = NOW() WHERE booking_id = ?",
      [Math.round(subtotal * 100) / 100, maxGuests, bookingId]);

    await conn.commit();
    res.json({ status: true, message: "Meal plan saved", data: { booking_id: bookingId, days: sorted.length, subtotal } });
  } catch (err) {
    await conn.rollback();
    console.error("❌ POST meal-plans/booking:", err);
    fail(res, 500, err.message);
  } finally {
    conn.release();
  }
});

/** Day-by-day plan of a booking ({ days: [] } for single-day bookings). Also used by GET /bookings/:id. */
async function loadBookingPlan(bookingId) {
  await ensureSchema();
  const [days] = await pool.query(
    "SELECT id, DATE_FORMAT(event_date,'%Y-%m-%d') date, day_number FROM booking_meal_days WHERE booking_id = ? ORDER BY event_date", [bookingId]);
  if (!days.length) return { booking_id: bookingId, days: [], subtotal: 0 };
  const [slots] = await pool.query(
    `SELECT id, booking_day_id, meal_slot_id, slot_name, veg_guests, non_veg_guests FROM booking_meal_slots
     WHERE booking_day_id IN (?) ORDER BY sort_order, id`, [days.map(d => d.id)]);
  const [items] = slots.length ? await pool.query(
    `SELECT bmi.booking_slot_id, bmi.menu_item_id, COALESCE(bmi.item_name, mi.name) name, bmi.price
     FROM booking_meal_items bmi LEFT JOIN menu_items mi ON mi.menu_item_id = bmi.menu_item_id
     WHERE bmi.booking_slot_id IN (?) ORDER BY bmi.id`, [slots.map(s => s.id)]) : [[]];
  let subtotal = 0;
  const out = days.map(d => ({
    date: d.date, day_number: d.day_number,
    slots: slots.filter(s => s.booking_day_id === d.id).map(s => {
      const list = items.filter(i => i.booking_slot_id === s.id).map(i => ({ menu_item_id: i.menu_item_id, name: i.name, price: Number(i.price) }));
      const guests = s.veg_guests + s.non_veg_guests;
      const total = list.reduce((a, i) => a + i.price * guests, 0);
      subtotal += total;
      return { slot_id: s.meal_slot_id, slot_name: s.slot_name, veg_guests: s.veg_guests, non_veg_guests: s.non_veg_guests, items: list, total };
    }),
  }));
  return { booking_id: bookingId, days: out, subtotal: Math.round(subtotal * 100) / 100 };
}

/** GET /meal-plans/booking/:bookingId : the saved plan, day by day. */
router.get("/booking/:bookingId", async (req, res) => {
  const bookingId = toInt(req.params.bookingId);
  if (!bookingId) return fail(res, 400, "Invalid booking id");
  try {
    res.json({ status: true, data: await loadBookingPlan(bookingId) });
  } catch (err) {
    console.error("❌ GET meal-plans/booking:", err);
    fail(res, 500, err.message);
  }
});

// ───────────────────────────── admin ─────────────────────────────

/** GET /meal-plans/admin : slots + combos (incl. inactive) + all dish groups for mapping. */
router.get("/admin", async (req, res) => {
  try {
    const lvl = await getCourseLevel();
    const slots = await loadSlots({ includeInactive: true });
    const combos = await loadCombos({ includeInactive: true });
    const [courses] = await pool.query(`SELECT id, name, status FROM ${lvl.table} ORDER BY id`);
    courses.forEach(c => { c.image = `${lvl.route}/image/${c.id}`; });
    res.json({ status: true, data: { course_level: lvl.level, slots, combos, courses } });
  } catch (err) {
    console.error("❌ GET meal-plans/admin:", err);
    fail(res, 500, err.message);
  }
});

function readSlotBody(body) {
  const name = String(body?.name || "").trim();
  const short = String(body?.short_name || "").trim() || name.split(/[\s/]+/)[0];
  if (!name) return { error: "Slot name is required" };
  if (name.length > 100 || short.length > 40) return { error: "Name is too long" };
  const course_ids = [...new Set((Array.isArray(body.course_ids) ? body.course_ids : []).map(toInt).filter(Boolean))];
  return {
    name, short, course_ids,
    icon: String(body.icon || "sun").slice(0, 40),
    start: cleanTime(body.start_time), end: cleanTime(body.end_time),
    status: body.status === "inactive" ? "inactive" : "active",
  };
}

async function writeSlotCourses(conn, slotId, ids) {
  await conn.query("DELETE FROM meal_slot_courses WHERE slot_id = ?", [slotId]);
  if (ids.length) await conn.query("INSERT INTO meal_slot_courses (slot_id, course_id) VALUES ?", [ids.map(id => [slotId, id])]);
}

router.post("/slots", async (req, res) => {
  const b = readSlotBody(req.body);
  if (b.error) return fail(res, 400, b.error);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[{ next }]] = await conn.query("SELECT COALESCE(MAX(sort_order),0)+1 next FROM meal_slots");
    const [r] = await conn.query(
      "INSERT INTO meal_slots (name, short_name, icon, start_time, end_time, sort_order, status) VALUES (?,?,?,?,?,?,?)",
      [b.name, b.short, b.icon, b.start, b.end, next, b.status]);
    await writeSlotCourses(conn, r.insertId, b.course_ids);
    await conn.commit();
    res.json({ status: true, message: "Meal slot created", id: r.insertId });
  } catch (err) {
    await conn.rollback(); console.error("❌ POST meal slot:", err); fail(res, 500, err.message);
  } finally { conn.release(); }
});

router.put("/slots/:id", async (req, res) => {
  const id = toInt(req.params.id);
  const b = readSlotBody(req.body);
  if (!id) return fail(res, 400, "Invalid id");
  if (b.error) return fail(res, 400, b.error);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query(
      "UPDATE meal_slots SET name=?, short_name=?, icon=?, start_time=?, end_time=?, status=? WHERE id=?",
      [b.name, b.short, b.icon, b.start, b.end, b.status, id]);
    if (!r.affectedRows) { await conn.rollback(); return fail(res, 404, "Meal slot not found"); }
    await writeSlotCourses(conn, id, b.course_ids);
    await conn.commit();
    res.json({ status: true, message: "Meal slot updated" });
  } catch (err) {
    await conn.rollback(); console.error("❌ PUT meal slot:", err); fail(res, 500, err.message);
  } finally { conn.release(); }
});

/** PATCH /slots/:id/courses  { course_ids } : quick chip toggle from the admin card. */
router.patch("/slots/:id/courses", async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return fail(res, 400, "Invalid id");
  const ids = [...new Set((Array.isArray(req.body?.course_ids) ? req.body.course_ids : []).map(toInt).filter(Boolean))];
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await writeSlotCourses(conn, id, ids);
    await conn.commit();
    res.json({ status: true, message: "Mapping saved" });
  } catch (err) {
    await conn.rollback(); fail(res, 500, err.message);
  } finally { conn.release(); }
});

router.patch("/slots/:id/status", async (req, res) => {
  const id = toInt(req.params.id);
  const status = req.body?.status === "inactive" ? "inactive" : "active";
  try {
    await pool.query("UPDATE meal_slots SET status=? WHERE id=?", [status, id]);
    res.json({ status: true, message: `Meal slot ${status}` });
  } catch (err) { fail(res, 500, err.message); }
});

/** PUT /slots-order  { ids: [..] } : display order. */
router.put("/slots-order", async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(toInt).filter(Boolean);
  try {
    for (let i = 0; i < ids.length; i++) await pool.query("UPDATE meal_slots SET sort_order=? WHERE id=?", [i + 1, ids[i]]);
    res.json({ status: true, message: "Order saved" });
  } catch (err) { fail(res, 500, err.message); }
});

router.delete("/slots/:id", async (req, res) => {
  const id = toInt(req.params.id);
  try {
    // Past bookings keep their copy of the slot name; only the link is cleared.
    await pool.query("UPDATE booking_meal_slots SET meal_slot_id = NULL WHERE meal_slot_id = ?", [id]);
    const [r] = await pool.query("DELETE FROM meal_slots WHERE id = ?", [id]);
    if (!r.affectedRows) return fail(res, 404, "Meal slot not found");
    res.json({ status: true, message: "Meal slot deleted" });
  } catch (err) { console.error("❌ DELETE meal slot:", err); fail(res, 500, err.message); }
});

function readComboBody(body) {
  const name = String(body?.name || "").trim();
  if (!name) return { error: "Combo name is required" };
  if (name.length > 100) return { error: "Name is too long" };
  const slot_ids = [...new Set((Array.isArray(body.slot_ids) ? body.slot_ids : []).map(toInt).filter(Boolean))];
  if (!slot_ids.length) return { error: "Select at least one meal slot" };
  return {
    name, slot_ids,
    description: body.description ? String(body.description).trim().slice(0, 255) : null,
    status: body.status === "inactive" ? "inactive" : "active",
  };
}

async function writeComboSlots(conn, comboId, ids) {
  await conn.query("DELETE FROM meal_combo_slots WHERE combo_id = ?", [comboId]);
  await conn.query("INSERT INTO meal_combo_slots (combo_id, slot_id) VALUES ?", [ids.map(id => [comboId, id])]);
}

router.post("/combos", async (req, res) => {
  const b = readComboBody(req.body);
  if (b.error) return fail(res, 400, b.error);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[{ next }]] = await conn.query("SELECT COALESCE(MAX(sort_order),0)+1 next FROM meal_combos");
    const [r] = await conn.query("INSERT INTO meal_combos (name, description, sort_order, status) VALUES (?,?,?,?)", [b.name, b.description, next, b.status]);
    await writeComboSlots(conn, r.insertId, b.slot_ids);
    await conn.commit();
    res.json({ status: true, message: "Combo created", id: r.insertId });
  } catch (err) {
    await conn.rollback(); console.error("❌ POST combo:", err); fail(res, 500, err.message);
  } finally { conn.release(); }
});

router.put("/combos/:id", async (req, res) => {
  const id = toInt(req.params.id);
  const b = readComboBody(req.body);
  if (!id) return fail(res, 400, "Invalid id");
  if (b.error) return fail(res, 400, b.error);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [r] = await conn.query("UPDATE meal_combos SET name=?, description=?, status=? WHERE id=?", [b.name, b.description, b.status, id]);
    if (!r.affectedRows) { await conn.rollback(); return fail(res, 404, "Combo not found"); }
    await writeComboSlots(conn, id, b.slot_ids);
    await conn.commit();
    res.json({ status: true, message: "Combo updated" });
  } catch (err) {
    await conn.rollback(); console.error("❌ PUT combo:", err); fail(res, 500, err.message);
  } finally { conn.release(); }
});

router.patch("/combos/:id/status", async (req, res) => {
  const status = req.body?.status === "inactive" ? "inactive" : "active";
  try {
    await pool.query("UPDATE meal_combos SET status=? WHERE id=?", [status, toInt(req.params.id)]);
    res.json({ status: true, message: `Combo ${status}` });
  } catch (err) { fail(res, 500, err.message); }
});

router.delete("/combos/:id", async (req, res) => {
  try {
    const [r] = await pool.query("DELETE FROM meal_combos WHERE id = ?", [toInt(req.params.id)]);
    if (!r.affectedRows) return fail(res, 404, "Combo not found");
    res.json({ status: true, message: "Combo deleted" });
  } catch (err) { fail(res, 500, err.message); }
});

router.loadBookingPlan = loadBookingPlan;
module.exports = router;
