CREATE TABLE admins (
  phone TEXT PRIMARY KEY,               -- digits only, with country code
  user_id INTEGER UNIQUE,               -- Telegram ID, NULL until the admin shares their number
  license_limit INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  max_license_days INTEGER NOT NULL,
  expires_at INTEGER NOT NULL           -- UTC milliseconds
);
