import { sql } from "../config/database.js";
import { createSqlRepository, rowToEntity } from "../db/sqlRepository.js";
import { REQUIRED_FIELDS } from "../validators/profiles.validator.js";

/**
 * One entry per signup category. Each category lives in its own table
 * (see migration 024); `jsonColumns` are the list-valued fields stored as JSONB.
 */
const CATEGORY_CONFIG = {
  artist: { table: "artists", jsonColumns: ["availableEvents", "regions", "workFiles", "cardPhotos", "bookingForm", "shows", "playlist", "missingFields"], person: true },
  dancer: { table: "dancers", jsonColumns: ["availableEvents", "regions", "workFiles", "cardPhotos", "bookingForm", "shows", "playlist", "missingFields"], person: true },
  musician: { table: "musicians", jsonColumns: ["availableEvents", "regions", "workFiles", "cardPhotos", "bookingForm", "shows", "playlist", "missingFields"], person: true },
  temple: { table: "temples", jsonColumns: ["services", "gallery", "missingFields"], person: false },
  dharamshala: { table: "dharamshalas", jsonColumns: ["amenities", "propertyPhotos", "missingFields"], person: false },
  mandal: { table: "mandals", jsonColumns: ["sevaTypes", "missingFields"], person: false },
};

const repositories = Object.fromEntries(
  Object.entries(CATEGORY_CONFIG).map(([category, { table, jsonColumns }]) => [
    category,
    createSqlRepository(table, { jsonColumns }),
  ]),
);

const isBlank = (value) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);

/** Required details (see REQUIRED_FIELDS) that `data` doesn't have yet; empty means the profile is complete. */
export const missingFieldsFor = (category, data) => REQUIRED_FIELDS[category].filter((field) => isBlank(data[field]));

/** Re-checks a saved profile after an edit and stores the new list of missing details if it changed. */
export async function syncCompleteness(category, row) {
  if (!row) return row;
  const missing = missingFieldsFor(category, row);
  if (JSON.stringify(missing) === JSON.stringify(row.missingFields ?? [])) return row;
  return repositories[category].update(row.id, { missingFields: missing });
}

export const isCategory = (value) => Object.hasOwn(CATEGORY_CONFIG, value);

export const profileRepository = (category) => repositories[category];

export const categoryTable = (category) => CATEGORY_CONFIG[category].table;

/** The profile row `userId` holds in `category`, or null. */
export const findProfileByUser = (category, userId) => repositories[category].findOne("user_id = $1", [userId]);

/** Every category a user has registered for, as `{ id, category, status }`. */
export async function listProfilesForUser(userId) {
  const rows = await sql(
    `SELECT id, type, status, is_complete, missing_fields FROM all_registrations WHERE user_id = $1 ORDER BY created_at`,
    [userId],
  );
  return rows.map((row) => ({
    id: row.id,
    category: row.type,
    status: row.status,
    isComplete: row.is_complete,
    missing: row.missing_fields,
  }));
}

/**
 * `all_registrations` without the profiles of deleted accounts. Deleting a user keeps their rows (see UserModel.softDelete),
 * so anything an admin sees or counts must read from this, or a deleted person's registration stays "pending" for ever.
 */
export const LIVE_REGISTRATIONS = `(SELECT r.* FROM all_registrations r
    JOIN users o ON o.id = r.user_id AND o.deleted_at IS NULL) AS live_registrations`;

/** What the team has to act on: submitted with every required detail, and not yet decided. */
export const AWAITING_REVIEW = "status = 'pending' AND is_complete";

/** Admin roll-up across all categories, optionally filtered. */
export async function listAllRegistrations({ type, status, complete } = {}) {
  const conditions = [];
  const params = [];
  if (type) {
    params.push(type);
    conditions.push(`type = $${params.length}`);
  }
  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (complete !== undefined) conditions.push(`is_complete = ${complete === "true" ? "TRUE" : "FALSE"}`);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = await sql(
    `SELECT id, user_id, type, status, display_name, full_name, email, phone, created_at, is_complete, missing_fields
     FROM ${LIVE_REGISTRATIONS} ${where} ORDER BY created_at DESC`,
    params,
  );
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    type: row.type,
    status: row.status,
    displayName: row.display_name,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    createdAt: row.created_at,
    isComplete: row.is_complete,
    missing: row.missing_fields,
  }));
}

/** A profile joined with its owner's account details, for the admin detail view. */
export async function findProfileWithAccount(category, id) {
  const profile = await repositories[category].findById(id);
  if (!profile) return null;
  const [owner] = await sql(`SELECT id, full_name, email, mobile FROM users WHERE id = $1`, [profile.userId]);
  return {
    ...profile,
    account: owner ? { id: owner.id, fullName: owner.full_name, email: owner.email, mobile: owner.mobile } : null,
  };
}

/**
 * What each category shows to the public. This is a list of what MAY be shown, so a new column (an ID proof, a certificate, a
 * private phone number) stays private until someone decides otherwise here.
 */
const PERFORMER_PUBLIC = [
  "city", "state", "profilePhoto", "coverPhoto", "primarySpecialty", "secondarySpecialty", "experience", "guruName", "bio", "portfolioLink",
  "availableEvents", "regions", "honorarium", "travelWillingness", "workFiles", "cardPhotos", "bookingForm", "shows", "playlist",
];

const PUBLIC_FIELDS = {
  artist: PERFORMER_PUBLIC,
  dancer: PERFORMER_PUBLIC,
  musician: PERFORMER_PUBLIC,
  temple: [
    "templeName", "deity", "templeType", "yearEstablished", "trustName", "address", "city", "state", "pinCode", "mapsLink",
    "openingTime", "closingTime", "aartiTimings", "services", "description", "primaryPhoto", "gallery",
  ],
  dharamshala: [
    "name", "trustName", "distanceFromTemple", "address", "state", "totalRooms", "dormitoryBeds", "pricingMode",
    "suggestedPrice", "amenities", "coverPhoto", "propertyPhotos",
  ],
  mandal: [
    "mandalName", "mandalType", "foundingYear", "state", "city", "address", "officialPhone", "presidentName", "memberCountBand",
    "sevaTypes", "recurringEvents", "logo",
  ],
};

/** Approved profiles of one category, holding only what may be public — safe for the website. */
export async function listPublicProfiles(category) {
  const { table, person } = CATEGORY_CONFIG[category];
  const rows = await sql(
    `SELECT t.*, u.full_name AS owner_name, u.avatar_url AS owner_photo, u.social_links AS owner_links
     FROM "${table}" t JOIN users u ON u.id = t.user_id AND u.deleted_at IS NULL AND u.is_blocked = FALSE
     WHERE t.status = 'approved' ORDER BY t.created_at DESC`,
  );
  const allowed = ["id", "status", "createdAt", "ownerName", ...PUBLIC_FIELDS[category]];
  // A performer is the person: their own photo and links belong on their page. A temple or a mandal is not its account holder.
  if (person) allowed.push("ownerPhoto", "ownerLinks");
  return rows.map((row) => {
    const entity = rowToEntity(row);
    return Object.fromEntries(allowed.filter((key) => key in entity).map((key) => [key, entity[key]]));
  });
}
