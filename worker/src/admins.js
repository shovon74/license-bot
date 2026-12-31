export const MAX_ADMINS = 10;

// Returns digits only, or null if this cannot be a full international number.
export function normalizePhone(text) {
  const digits = text.replace(/[\s+()-]/g, "");
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}

export function findByPhone(db, phone) {
  return db.prepare("SELECT * FROM admins WHERE phone = ?").bind(phone).first();
}

export function findByUserId(db, userId) {
  return db.prepare("SELECT * FROM admins WHERE user_id = ?").bind(userId).first();
}

export async function listAdmins(db) {
  const { results } = await db.prepare("SELECT * FROM admins ORDER BY phone").bind().all();
  return results;
}

// Returns null if the phone already exists or the admin list is full.
export function addAdmin(db, { phone, limit, maxLicenseDays, expiresAt }) {
  return db
    .prepare(
      `INSERT INTO admins (phone, license_limit, max_license_days, expires_at)
       SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM admins) < ?
       ON CONFLICT DO NOTHING RETURNING *`,
    )
    .bind(phone, limit, maxLicenseDays, expiresAt, MAX_ADMINS)
    .first();
}

export function editAdmin(db, { phone, limit, maxLicenseDays, expiresAt }) {
  return db
    .prepare(
      `UPDATE admins SET license_limit = ?, max_license_days = ?, expires_at = ?
       WHERE phone = ? RETURNING *`,
    )
    .bind(limit, maxLicenseDays, expiresAt, phone)
    .first();
}

export function removeAdmin(db, phone) {
  return db.prepare("DELETE FROM admins WHERE phone = ? RETURNING *").bind(phone).first();
}

// Returns null if the phone is unknown or already linked to another account.
export function linkAdmin(db, phone, userId) {
  return db
    .prepare(
      `UPDATE admins SET user_id = ?
       WHERE phone = ? AND (user_id IS NULL OR user_id = ?) RETURNING *`,
    )
    .bind(userId, phone, userId)
    .first();
}

// One statement, so simultaneous requests cannot go over the limit.
export function takeLicense(db, userId, licenseDays, now) {
  return db
    .prepare(
      `UPDATE admins SET used = used + 1
       WHERE user_id = ? AND used < license_limit AND expires_at > ? AND max_license_days >= ?
       RETURNING *`,
    )
    .bind(userId, now, licenseDays)
    .first();
}

export function giveLicenseBack(db, userId) {
  return db
    .prepare("UPDATE admins SET used = used - 1 WHERE user_id = ? AND used > 0")
    .bind(userId)
    .run();
}
