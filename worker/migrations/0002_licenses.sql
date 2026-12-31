CREATE TABLE licenses (
  hwid TEXT PRIMARY KEY,                -- full HWID the license is bound to
  license_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,          -- UTC milliseconds
  issued_by INTEGER NOT NULL,           -- Telegram ID that generated it
  issued_at INTEGER NOT NULL            -- UTC milliseconds
);
