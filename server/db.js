import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
const LIBRARY_DIR = path.resolve(process.env.LIBRARY_PATH || path.join(DATA_DIR, 'library'));
const DOWNLOADS_DIR = path.resolve(process.env.DOWNLOADS_PATH || path.join(DATA_DIR, 'downloads'));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LIBRARY_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

export const paths = { data: DATA_DIR, library: LIBRARY_DIR, downloads: DOWNLOADS_DIR };

export const db = new DatabaseSync(path.join(DATA_DIR, 'shelfarr.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS authors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foreign_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  description TEXT,
  image_url TEXT,
  monitored INTEGER NOT NULL DEFAULT 1,
  folder TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
  foreign_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_title TEXT NOT NULL,
  release_date TEXT,
  overview TEXT,
  cover_url TEXT,
  monitored INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'wanted',
  added_at TEXT NOT NULL,
  UNIQUE(author_id, foreign_id)
);

CREATE TABLE IF NOT EXISTS book_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL UNIQUE REFERENCES books(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  format TEXT,
  quality TEXT,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT,
  api_key TEXT,
  categories TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 25,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  host TEXT,
  port INTEGER,
  username TEXT,
  password TEXT,
  category TEXT,
  url_base TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
  book_title TEXT NOT NULL,
  author_name TEXT,
  title TEXT NOT NULL,
  indexer_id INTEGER,
  client_id INTEGER,
  size INTEGER NOT NULL DEFAULT 0,
  download_url TEXT,
  guid TEXT,
  format TEXT,
  download_id TEXT,
  download_path TEXT,
  progress REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  error TEXT,
  added_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER,
  event_type TEXT NOT NULL,
  title TEXT,
  message TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS idx_books_author ON books(author_id);
CREATE INDEX IF NOT EXISTS idx_queue_status ON queue(status);
CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at);
`);

export const all = (sql, ...params) => db.prepare(sql).all(...params);
export const get = (sql, ...params) => db.prepare(sql).get(...params);
export const run = (sql, ...params) => db.prepare(sql).run(...params);
export const now = () => new Date().toISOString();
export const bool = (v) => (v ? 1 : 0);

// ---------- migrations ----------
function ensureColumn(table, column, definition) {
  const exists = all(`PRAGMA table_info(${table})`).some((c) => c.name === column);
  if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}

// Tracks the last automatic search attempt per book so misses cool down.
ensureColumn('books', 'last_search_at', 'last_search_at TEXT');

// ---------- settings ----------
const DEFAULTS = {
  rootFolder: paths.library,
  downloadsFolder: paths.downloads,
  namingTemplate: '{Author}/{Title} ({Year})',
  preferredFormat: 'epub,mobi,azw3,pdf',
  autoSearch: 'true',
  autoSearchInterval: '60',
  autoSearchRetryHours: '24',
  grabDelay: '0',
};

export function getSettings() {
  const rows = all('SELECT key, value FROM settings');
  const out = { ...DEFAULTS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function setSettings(patch) {
  const stmt = db.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) continue;
    stmt.run(String(key), String(value));
  }
  return getSettings();
}

export function logEvent(eventType, title, message, bookId = null) {
  run(
    'INSERT INTO history(book_id, event_type, title, message, created_at) VALUES(?,?,?,?,?)',
    bookId, eventType, title || '', message || '', now()
  );
}

// ---------- first run ----------
function seed() {
  const count = get('SELECT COUNT(*) AS n FROM settings').n;
  if (count === 0) setSettings(DEFAULTS);

  if (get('SELECT COUNT(*) AS n FROM indexers').n === 0) {
    run(
      'INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at) VALUES(?,?,?,?,?,?,?,?)',
      'Project Gutenberg', 'gutenberg', 'https://gutendex.com', '', '7000,7020', 1, 10, now()
    );
  }
  const hasBuiltinClient = get("SELECT id FROM clients WHERE type = 'builtin'");
  if (!hasBuiltinClient) {
    run(
      'INSERT INTO clients(name, type, host, port, username, password, category, url_base, enabled, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'Built-in Downloader', 'builtin', '', 0, '', '', '', '', 1, now()
    );
  }
}
seed();

export function defaultSettings() {
  return DEFAULTS;
}
