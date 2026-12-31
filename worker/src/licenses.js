// One active license per HWID. The Worker records every key it issues here,
// and refuses to issue a second one while the HWID still has an unexpired license.

// Returns the unexpired license row for this HWID, or null.
export function findValidLicense(db, hwid, now) {
  return db
    .prepare("SELECT * FROM licenses WHERE hwid = ? AND expires_at > ?")
    .bind(hwid, now)
    .first();
}

// Insert or overwrite the record for this HWID. A renewal replaces the old row.
export function recordLicense(db, { hwid, licenseKey, expiresAt, issuedBy, issuedAt }) {
  return db
    .prepare(
      `INSERT INTO licenses (hwid, license_key, expires_at, issued_by, issued_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(hwid) DO UPDATE SET
         license_key = excluded.license_key,
         expires_at = excluded.expires_at,
         issued_by = excluded.issued_by,
         issued_at = excluded.issued_at`,
    )
    .bind(hwid, licenseKey, expiresAt, issuedBy, issuedAt)
    .run();
}
