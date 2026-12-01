CREATE TABLE IF NOT EXISTS reviews (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 500),
  lang TEXT NOT NULL CHECK (lang IN ('en','es')),
  first_name TEXT,
  google_account_hash TEXT
);
