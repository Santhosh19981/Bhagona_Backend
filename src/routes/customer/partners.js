const express = require("express");
const router = express.Router();
const db = require("../../db");
const { blobSafe, proxify } = require("../../lib/imageProxy");
const { priceMenuForVendors, priceServiceItemsForVendors } = require("../vendor_catalog");
const { priceMenuForChefs } = require("../chef_catalog");
const { getActiveRules, evaluateOrder, ruleLabel } = require("../discounts");
const { attachAndSortBySubscription } = require("../subscriptions");

/**
 * Prices the customer's selected menu for each partner (catering vendor or chef) and, with a
 * guest count, the whole order with that partner's discount rules (own + Bhagona-wide).
 *   query.menu_item_ids = 1,2,3        dishes the customer picked
 *   query.guest_count   = 120          guests (enables pricing_summary)
 *   query.servings      = id:qty,...   multi-day meal plans: guests served per dish across all meals
 * Adds `menu_pricing` and `pricing_summary` to each row in place.
 */
async function attachMenuPricing(rows, query, priceFn) {
    const menuItemIds = String(query.menu_item_ids || "")
        .split(",")
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    if (!menuItemIds.length || !rows.length) return;

    const partnerIds = rows.map((r) => Number(r.user_id));
    const pricing = await priceFn(partnerIds, [...new Set(menuItemIds)]);
    rows.forEach((r) => { r.menu_pricing = pricing.get(Number(r.user_id)) || null; });

    const guestCount = Math.floor(Number(query.guest_count) || 0);
    if (guestCount <= 0) return;

    // Multi-day meal plans: the bill is sum(partner price x servings) instead of plate x guests.
    const servings = new Map();
    String(query.servings || "").split(",").forEach((pair) => {
        const [id, qty] = pair.split(":").map((v) => Math.floor(Number(v)));
        if (id > 0 && qty > 0) servings.set(id, (servings.get(id) || 0) + qty);
    });

    const rules = await getActiveRules(partnerIds);
    rows.forEach((r) => {
        const mp = r.menu_pricing;
        if (!mp || mp.missing.length > 0 || !(mp.per_plate_total > 0)) return; // can't take this order
        const pid = Number(r.user_id);
        const partnerRules = rules.filter((x) => x.vendor_id === null || x.vendor_id === pid);
        let subtotal = Math.round(mp.per_plate_total * guestCount * 100) / 100;
        if (servings.size) {
            const priceOf = new Map((mp.items || []).map((i) => [Number(i.menu_item_id), Number(i.price) || 0]));
            let sum = 0;
            servings.forEach((qty, id) => { sum += (priceOf.get(id) || 0) * qty; });
            subtotal = Math.round(sum * 100) / 100;
        }
        r.pricing_summary = {
            per_plate: mp.per_plate_total,
            guests: guestCount,
            meal_plan: servings.size > 0,
            subtotal,
            ...evaluateOrder(partnerRules, { guestCount, billAmount: subtotal, perPlate: mp.per_plate_total }),
        };
    });
}

/**
 * Service flow (Kirana, Poultry, Tenthouse, ...): prices the customer's cart of one service
 * for each vendor and applies that vendor's bill-amount discount rules (+ Bhagona-wide ones).
 * Guest-count rules don't apply: a service order has no guests.
 *   itemsParam = "id:qty,id:qty"
 * Adds `item_pricing` and `pricing_summary` to each row; `offers` lists the vendor's active
 * bill-amount offers even without a cart.
 */
async function attachServicePricing(rows, serviceId, itemsParam) {
    if (!rows.length || !(serviceId > 0)) return;
    const partnerIds = rows.map((r) => Number(r.user_id));
    const rules = (await getActiveRules(partnerIds)).filter((x) => x.rule_type === "bill_amount");
    const rulesFor = (pid) => rules.filter((x) => x.vendor_id === null || x.vendor_id === pid);
    rows.forEach((r) => {
        r.offers = rulesFor(Number(r.user_id)).map((x) => ({ id: x.id, title: x.title, scope: x.scope, label: ruleLabel(x).text }));
    });

    const qty = new Map();
    String(itemsParam || "").split(",").forEach((pair) => {
        const [id, q] = pair.split(":").map((v) => Math.floor(Number(v)));
        if (id > 0 && q > 0) qty.set(id, Math.min((qty.get(id) || 0) + q, 100000));
    });
    if (!qty.size) return;

    const pricing = await priceServiceItemsForVendors(partnerIds, serviceId, qty);
    rows.forEach((r) => {
        const ip = pricing.get(Number(r.user_id)) || null;
        r.item_pricing = ip;
        if (!ip || ip.missing.length > 0 || !(ip.subtotal > 0)) return; // can't take this order
        r.pricing_summary = {
            subtotal: ip.subtotal,
            ...evaluateOrder(rulesFor(Number(r.user_id)), { guestCount: 0, billAmount: ip.subtotal }),
        };
    });
}

/** Active offers per chef (their own + Bhagona-wide), shown as badges on the chef cards. */
async function attachOfferBadges(rows) {
    if (!rows.length) return;
    const rules = await getActiveRules(rows.map((r) => Number(r.user_id)));
    rows.forEach((r) => {
        const pid = Number(r.user_id);
        r.offers = rules
            .filter((x) => x.vendor_id === pid || x.vendor_id === null)
            .map((x) => ({ id: x.id, title: x.title, scope: x.scope, label: ruleLabel(x).text }));
    });
}

// -------------------------------------------------------------
// GET PUBLIC CHEFS (role = 2, active & approved)
// Optional (chef flow after menu selection): menu_item_ids, guest_count, servings
//   -> each chef gets `menu_pricing` (cooking price per person for that menu) and
//      `pricing_summary` (total, discount, upcoming offers), same as catering vendors.
// -------------------------------------------------------------
router.get("/chefs", async (req, res) => {
    try {
        const [rows] = await db.query(
            `SELECT user_id, name, email, mobile, experience, cookingstyle, services,
              address, \`describe\`, ${blobSafe("image", "image")}, rating, age, businessname, createdAt
       FROM Users
       WHERE role = 2 AND isactive = 1 AND isapproved = 1`
        );

        const processedRows = proxify(rows, req, { field: "image", idField: "user_id", route: "/profiles" });

        await attachMenuPricing(processedRows, req.query, priceMenuForChefs);
        await attachOfferBadges(processedRows);
        // Chefs on higher subscription plans are listed first
        await attachAndSortBySubscription(processedRows, 2);

        return res.json({ status: true, data: processedRows });
    } catch (err) {
        console.error("DB Error:", err);
        return res.status(500).json({ status: false, message: "Database error" });
    }
});

// -------------------------------------------------------------
// GET PUBLIC VENDORS (role = 3, active & approved)
// Optional: Filter by service_id
// -------------------------------------------------------------
router.get("/vendors", async (req, res) => {
    try {
        const { service_id } = req.query;
        let sql = `
            SELECT user_id, name, email, mobile, businessname, address, \`describe\`,
                   ${blobSafe("image", "image")}, rating, age, experience, cookingstyle, services, createdAt
            FROM Users
        `;
        let params = [];

        console.log(`🔍 Received request for vendors. service_id:`, service_id);

        if (service_id) {
            const cleanSid = service_id.toString().trim();
            console.log(`🔍 Cleaned service_id: [${cleanSid}]`);

            // Using a broader match and supporting multiple formats
            // Checking both the mapping table and the legacy column
            sql = `
                SELECT u.user_id, u.name, u.email, u.mobile, u.businessname, u.address, u.\`describe\`,
                       ${blobSafe("u.image", "image")}, u.rating, u.age, u.experience, u.cookingstyle, u.services, u.createdAt
                FROM Users u
                LEFT JOIN vendor_service_mappings vsm ON u.user_id = vsm.vendor_id
                WHERE u.role = 3 AND u.isactive = 1 AND u.isapproved = 1
                  AND (
                    vsm.service_id = ?
                    OR FIND_IN_SET(?, REPLACE(u.services, ' ', ''))
                    OR u.services = ?
                    OR u.services LIKE CONCAT('%,', ?, ',%')
                    OR u.services LIKE CONCAT(?, ',%')
                    OR u.services LIKE CONCAT('%,', ?)
                  )
                GROUP BY u.user_id
            `;
            params.push(cleanSid, cleanSid, cleanSid, cleanSid, cleanSid, cleanSid);
        } else {
            sql += `
                WHERE role = 3 AND isactive = 1 AND isapproved = 1
            `;
        }


        const [rows] = await db.query(sql, params);
        console.log(`✅ Found ${rows.length} vendors`);

        const processedRows = proxify(rows, req, { field: "image", idField: "user_id", route: "/profiles" });

        // Catering: price the customer's selected menu (menu_item_ids=1,2,3) for each vendor,
        // and with a guest count the whole order with that vendor's discount rules.
        await attachMenuPricing(processedRows, req.query, priceMenuForVendors);

        // Services: price the customer's item cart (items=id:qty,...) for each vendor.
        if (service_id) await attachServicePricing(processedRows, Number(service_id), req.query.items);

        // Vendors on higher subscription plans are listed first
        await attachAndSortBySubscription(processedRows, 3);

        return res.json({ status: true, data: processedRows });
    } catch (err) {
        console.error("DB Error:", err);
        return res.status(500).json({ status: false, message: "Database error" });
    }
});


module.exports = router;
