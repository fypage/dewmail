-- 露水信箱 DewMail · D1 schema
-- 用法: wrangler d1 execute dewmail --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS domains (
  name       TEXT PRIMARY KEY,
  role       TEXT NOT NULL DEFAULT '备用',
  enabled    INTEGER NOT NULL DEFAULT 1,
  mx         INTEGER NOT NULL DEFAULT 1,
  spf        INTEGER NOT NULL DEFAULT 1,
  dkim       INTEGER NOT NULL DEFAULT 1,
  dmarc      INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token      TEXT NOT NULL UNIQUE,
  mode       TEXT NOT NULL CHECK(mode IN ('separate', 'shared')),
  local      TEXT NOT NULL,
  domain     TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mailboxes_lookup ON mailboxes(mode, local, domain);
CREATE INDEX IF NOT EXISTS idx_mailboxes_expires ON mailboxes(expires_at);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id  INTEGER NOT NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  sender_addr TEXT NOT NULL DEFAULT '',
  to_domain   TEXT NOT NULL DEFAULT '',
  subject     TEXT NOT NULL DEFAULT '',
  body_text   TEXT NOT NULL DEFAULT '',
  body_html   TEXT,
  code        TEXT,
  raw         TEXT,
  received_at INTEGER NOT NULL,
  read        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_messages_mailbox ON messages(mailbox_id, received_at);
CREATE INDEX IF NOT EXISTS idx_messages_domain ON messages(to_domain, received_at);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  domain     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
