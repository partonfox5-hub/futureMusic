"use strict";

const { randomBytes } = require("node:crypto");
const express = require("express");

const BASE = "/helpthehomeless";
const ROLES = {
  business: "Local business",
  resource: "Resource provider or organization",
  individual: "Individual provider",
  seeker: "Person seeking help"
};
const KINDS = { housing: "Housing", job: "Jobs and paid work", resource: "Other resources" };
const HOUSING_TYPES = { room: "Room", hotel: "Hotel or motel room", apartment: "Apartment" };
const HOUSING_AGREEMENT =
  "I have permission to offer this space. I agree to charge no more than $10 per day, including all mandatory fees, for stays arranged through this listing.";
const PAGE_SIZE = 24;

const PROFILE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hth_profiles (
    user_id BIGINT UNSIGNED PRIMARY KEY,
    role VARCHAR(16) NOT NULL,
    name VARCHAR(100) NOT NULL,
    city VARCHAR(100) NOT NULL,
    needs VARCHAR(1000) NOT NULL DEFAULT '',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

const LISTING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS hth_listings (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    kind VARCHAR(16) NOT NULL,
    title VARCHAR(120) NOT NULL,
    description VARCHAR(1500) NOT NULL,
    city VARCHAR(100) NOT NULL,
    contact_email VARCHAR(254) NOT NULL,
    housing_type VARCHAR(16),
    daily_cents SMALLINT UNSIGNED,
    agreed_at TIMESTAMP NULL DEFAULT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX hth_by_owner (user_id, id),
    INDEX hth_by_status (active, kind, daily_cents, id),
    CONSTRAINT hth_housing_limit CHECK (
      (kind = 'housing' AND housing_type IS NOT NULL AND daily_cents IS NOT NULL
        AND daily_cents BETWEEN 0 AND 1000 AND agreed_at IS NOT NULL)
      OR (kind <> 'housing' AND housing_type IS NULL AND daily_cents IS NULL AND agreed_at IS NULL)
    )
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function validEmail(value) {
  return value.length <= 254 && /^[^\s@?#&%<>"']+@[^\s@?#&%<>"']+\.[^\s@?#&%<>"']+$/.test(value);
}

function listingInput(body, kind) {
  const item = {
    kind,
    title: text(body.title),
    description: text(body.description),
    city: text(body.city),
    contact_email: text(body.contactEmail),
    housing_type: text(body.housingType),
    dailyRate: text(body.dailyRate),
    agreed: body.housingAgreement === "yes",
    share: body.shareContact === "yes"
  };
  const errors = [];
  if (!item.title || item.title.length > 120) errors.push("Enter a title of 1-120 characters.");
  if (!item.city || item.city.length > 100) errors.push("Enter a city or service area of 1-100 characters.");
  if (!item.description || item.description.length > 1500) errors.push("Describe the offer in 1-1,500 characters.");
  if (!validEmail(item.contact_email)) errors.push("Enter a valid contact email for this listing.");
  if (!item.share) errors.push("Confirm that signed-in members can see your listing contact email.");
  if (kind === "housing") {
    if (!Object.hasOwn(HOUSING_TYPES, item.housing_type)) errors.push("Choose the type of housing.");
    const rate = /^(?:[0-9]|10)(?:\.\d{1,2})?$/.test(item.dailyRate)
      ? Math.round(Number(item.dailyRate) * 100) : NaN;
    if (!Number.isInteger(rate) || rate > 1000) errors.push("Enter a daily rate from $0 to $10. Enter 0 for free housing.");
    if (!item.agreed) errors.push("Check the housing agreement to list the space.");
    item.daily_cents = rate;
  }
  return { item, errors };
}

function canPublish(profile) {
  return profile && Object.hasOwn(ROLES, profile.role) && profile.role !== "seeker";
}

function createPortal({ query, requireLogin, rateLimit }) {
  const router = express.Router();
  let schemaReady;
  function dbReady() {
    schemaReady ??= query(PROFILE_SCHEMA)
      .then(() => query(LISTING_SCHEMA))
      .catch(error => {
        schemaReady = undefined;
        throw error;
      });
    return schemaReady;
  }

  const page = (res, view, data = {}, status = 200) =>
    res.status(status).render("help-the-homeless", {
      base: BASE, roles: ROLES, kinds: KINDS, housingTypes: HOUSING_TYPES,
      housingAgreement: HOUSING_AGREEMENT, view, ...data
    });

  function route(handler) {
    return async (req, res, next) => {
      try {
        await dbReady();
        await handler(req, res, next);
      } catch (error) {
        console.error("[housing portal]", error.code || error.name);
        if (res.headersSent) return next(error);
        page(res, "message", { message: "The portal is temporarily unavailable. Please try again shortly." }, 503);
      }
    };
  }

  async function getProfile(userId) {
    const { rows } = await query("SELECT role, name, city, needs FROM hth_profiles WHERE user_id = ?", [userId]);
    return rows[0];
  }

  async function getListing(id, userId) {
    if (!/^[1-9]\d{0,14}$/.test(id)) return undefined;
    const { rows } = await query("SELECT * FROM hth_listings WHERE id = ? AND user_id = ?", [id, userId]);
    return rows[0];
  }

  function csrf(req) {
    req.session.hthCsrf ??= randomBytes(32).toString("hex");
    return req.session.hthCsrf;
  }

  function requireCsrf(req, res, next) {
    if (!req.session.hthCsrf || req.body?.csrf !== req.session.hthCsrf) {
      return page(res, "message", { message: "This form expired. Go back to your account and try again." }, 403);
    }
    next();
  }

  function requireFormLogin(req, res, next) {
    if (!req.session?.userId) return res.redirect(303, BASE + "/account");
    return next();
  }

  router.use((req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    res.set("Referrer-Policy", "no-referrer");
    res.set("Content-Security-Policy", "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.locals.signedIn = Boolean(req.session?.userId);
    next();
  });

  router.get("/", route(async (req, res) => {
    const kind = Object.hasOwn(KINDS, text(req.query.kind)) ? req.query.kind : "";
    const index = Math.max(1, Math.min(1000, Number.parseInt(text(req.query.page), 10) || 1));
    const { rows } = await query(`
      SELECT l.kind, l.title, l.description, l.city, l.housing_type, l.daily_cents,
             p.name, p.role, CASE WHEN ? = 1 THEN l.contact_email ELSE NULL END AS contact_email
      FROM hth_listings l JOIN hth_profiles p ON p.user_id = l.user_id
      WHERE l.active = TRUE AND p.role IN ('business', 'resource', 'individual')
        AND (? = '' OR l.kind = ?)
      ORDER BY CASE WHEN l.kind = 'housing' AND l.daily_cents = 0 THEN 0 ELSE 1 END, l.id DESC
      LIMIT ? OFFSET ?
    `, [res.locals.signedIn ? 1 : 0, kind, kind, PAGE_SIZE + 1, (index - 1) * PAGE_SIZE]);
    page(res, "directory", {
      listings: rows.slice(0, PAGE_SIZE), kind, index,
      more: rows.length > PAGE_SIZE && index < 1000
    });
  }));

  router.get("/account", requireLogin, route(async (req, res) => {
    const userId = req.session.userId;
    const profile = await getProfile(userId);
    const { rows: listings } = await query(
      "SELECT id, kind, title, active, daily_cents FROM hth_listings WHERE user_id = ? ORDER BY id DESC", [userId]
    );
    page(res, "account", { profile, listings, provider: canPublish(profile), csrf: csrf(req) });
  }));

  router.get("/profile", requireLogin, route(async (req, res) => {
    const profile = await getProfile(req.session.userId);
    page(res, "profile", { profile: profile || {}, csrf: csrf(req), errors: [] });
  }));

  router.post("/profile", requireFormLogin, requireCsrf, rateLimit("hth-profile", 30, 3600000),
    route(async (req, res) => {
      const body = req.body || {};
      const profile = { role: text(body.role), name: text(body.name), city: text(body.city), needs: text(body.needs) };
      const errors = [];
      if (!Object.hasOwn(ROLES, profile.role)) errors.push("Choose what you represent.");
      if (!profile.name || profile.name.length > 100) errors.push("Enter a profile name of 1-100 characters.");
      if (!profile.city || profile.city.length > 100) errors.push("Enter a city or service area of 1-100 characters.");
      if (profile.needs.length > 1000) errors.push("Keep private needs to 1,000 characters or fewer.");
      if (errors.length) return page(res, "profile", { profile, errors, csrf: csrf(req) }, 422);
      await query(`
        INSERT INTO hth_profiles (user_id, role, name, city, needs) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE role = ?, name = ?, city = ?, needs = ?
      `, [req.session.userId, profile.role, profile.name, profile.city, profile.needs,
        profile.role, profile.name, profile.city, profile.needs]);
      res.redirect(303, BASE + "/account");
    }));

  function listingForm(res, req, item, errors = [], status = 200) {
    return page(res, "listing", { item, errors, csrf: csrf(req) }, status);
  }

  async function needsProvider(req, res, next) {
    const profile = await getProfile(req.session.userId);
    if (!canPublish(profile)) return res.redirect(303, BASE + "/account");
    res.locals.profile = profile;
    return next();
  }

  router.get("/listings/new/:kind", requireLogin, route(needsProvider), (req, res) => {
    const { kind } = req.params;
    if (!Object.hasOwn(KINDS, kind)) return res.redirect(302, BASE + "/account");
    listingForm(res, req, { kind, city: res.locals.profile.city });
  });

  router.get("/listings/:id/edit", requireLogin, route(needsProvider), route(async (req, res) => {
    const item = await getListing(req.params.id, req.session.userId);
    if (!item) return page(res, "message", { message: "This listing could not be found." }, 404);
    item.dailyRate = item.daily_cents === null ? "" : (item.daily_cents / 100).toFixed(2);
    item.agreed = Boolean(item.agreed_at);
    item.share = true;
    listingForm(res, req, item);
  }));

  router.post("/listings", requireFormLogin, requireCsrf, rateLimit("hth-listing", 40, 3600000),
    route(needsProvider), route(async (req, res) => {
      const kind = text(req.body.kind);
      if (!Object.hasOwn(KINDS, kind)) return res.redirect(303, BASE + "/account");
      const { item, errors } = listingInput(req.body, kind);
      if (errors.length) return listingForm(res, req, item, errors, 422);
      const housing = kind === "housing";
      await query(`
        INSERT INTO hth_listings
          (user_id, kind, title, description, city, contact_email, housing_type, daily_cents, agreed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, IF(?, CURRENT_TIMESTAMP, NULL))
      `, [req.session.userId, kind, item.title, item.description, item.city, item.contact_email,
        housing ? item.housing_type : null, housing ? item.daily_cents : null, housing ? 1 : 0]);
      res.redirect(303, BASE + "/account");
    }));

  router.post("/listings/:id", requireFormLogin, requireCsrf, rateLimit("hth-listing", 40, 3600000),
    route(async (req, res) => {
      const userId = req.session.userId;
      const existing = await getListing(req.params.id, userId);
      if (!existing) return page(res, "message", { message: "This listing could not be found." }, 404);
      const action = req.body.action;
      if (action === "delete") {
        await query("DELETE FROM hth_listings WHERE id = ? AND user_id = ?", [existing.id, userId]);
      } else if (action === "pause" || action === "publish") {
        if (action === "publish" && !canPublish(await getProfile(userId))) {
          return page(res, "message", { message: "Choose a provider role before publishing a listing." }, 403);
        }
        await query("UPDATE hth_listings SET active = ? WHERE id = ? AND user_id = ?", [action === "publish", existing.id, userId]);
      } else if (action === "save" && canPublish(await getProfile(userId))) {
        const { item, errors } = listingInput(req.body, existing.kind);
        item.id = existing.id;
        if (errors.length) return listingForm(res, req, item, errors, 422);
        const housing = item.kind === "housing";
        await query(`
          UPDATE hth_listings SET title = ?, description = ?, city = ?, contact_email = ?,
            housing_type = ?, daily_cents = ?, agreed_at = IF(?, CURRENT_TIMESTAMP, NULL)
          WHERE id = ? AND user_id = ?
        `, [item.title, item.description, item.city, item.contact_email,
          housing ? item.housing_type : null, housing ? item.daily_cents : null,
          housing ? 1 : 0, existing.id, userId]);
      } else {
        return page(res, "message", { message: "This listing action is unavailable." }, 400);
      }
      res.redirect(303, BASE + "/account");
    }));

  return router;
}

module.exports = createPortal;
