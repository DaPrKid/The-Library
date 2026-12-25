import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './passwords.js';
import { cleanSeriesName } from './metadata.js';

const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
const LIBRARY_DIR = path.resolve(process.env.LIBRARY_PATH || path.join(DATA_DIR, 'library'));
const DOWNLOADS_DIR = path.resolve(process.env.DOWNLOADS_PATH || path.join(DATA_DIR, 'downloads'));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(LIBRARY_DIR, { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

export const paths = { data: DATA_DIR, library: LIBRARY_DIR, downloads: DOWNLOADS_DIR };

export const dbPath = path.join(DATA_DIR, 'shelfarr.db');
export let db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
// A restore replaces the file and a long write can hold the lock; without this a
// second connection (or the same one, mid-restore) fails with SQLITE_BUSY.
db.exec('PRAGMA busy_timeout = 5000;');

// Kept as a string because it is re-applied after a backup is restored.
const SCHEMA = `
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

CREATE TABLE IF NOT EXISTS blocklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT NOT NULL UNIQUE,
  title TEXT,
  book_id INTEGER,
  book_title TEXT,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Keys for scripts and other apps. The secret is kept in token so it can be
-- shown again in Settings; token_hash is what a request is checked against.
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token TEXT,
  scope TEXT NOT NULL DEFAULT 'read',
  created_at TEXT NOT NULL,
  created_by INTEGER,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_books_author ON books(author_id);
CREATE INDEX IF NOT EXISTS idx_queue_status ON queue(status);
CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`;

db.exec(SCHEMA);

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

// Migrations are re-applied after a restore, so they must stay idempotent.
function migrate() {
// Keys made before the secret was stored cannot be shown again — only the
// hash was kept. A new key replaces one of those.
ensureColumn('api_tokens', 'token', 'token TEXT');

// Tracks the last automatic search attempt per book so misses cool down, and
// why the last attempt grabbed nothing so Wanted can explain itself.
ensureColumn('books', 'last_search_at', 'last_search_at TEXT');
ensureColumn('books', 'last_search_reason', 'last_search_reason TEXT');

// Series grouping. Open Library keeps series on the work record only, so it is
// filled in separately and `series_checked` stops those lookups repeating.
ensureColumn('books', 'series', 'series TEXT');
ensureColumn('books', 'series_index', 'series_index TEXT');
ensureColumn('books', 'series_ref', 'series_ref TEXT');
ensureColumn('books', 'series_checked', 'series_checked INTEGER NOT NULL DEFAULT 0');
// When the series question was last asked, so a book with no known series is
// asked about again after a month instead of never.
ensureColumn('books', 'series_checked_at', 'series_checked_at TEXT');

// Covers. A work record lists scans in upload order, which for a lot of classics
// starts with the bare cloth boards rather than the jacket, so covers are
// resolved from the book's printings: 0 never resolved, 1 chosen by Shelfarr,
// 2 chosen by hand (and never overwritten).
ensureColumn('books', 'cover_checked', 'cover_checked INTEGER NOT NULL DEFAULT 0');

// Edition detail. A work record describes "the book"; a file is one printing of
// it, and publisher/pages/ISBN/language only exist at that level.
ensureColumn('books', 'publisher', 'publisher TEXT');
ensureColumn('books', 'page_count', 'page_count INTEGER');
ensureColumn('books', 'isbn', 'isbn TEXT');
ensureColumn('books', 'language', 'language TEXT');

// Set when a person edits a book by hand: refreshes must not undo their work.
ensureColumn('books', 'metadata_locked', 'metadata_locked INTEGER NOT NULL DEFAULT 0');

// Tags (Calibre calls them tags; some sources call them subjects or genres).
ensureColumn('books', 'tags', 'tags TEXT');

// Reading progress and notes are personal data, separate from the file's metadata.
ensureColumn('books', 'read_status', "read_status TEXT NOT NULL DEFAULT 'unread'");
ensureColumn('books', 'rating', 'rating INTEGER');
ensureColumn('books', 'notes', 'notes TEXT');

// Which history row a metadata undo belongs to, and the snapshots that make an
// edit reversible: old field values plus a copy of each rewritten book file.
db.exec(`
CREATE TABLE IF NOT EXISTS book_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'edit',
  snapshot TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_book_revisions_book ON book_revisions(book_id, id DESC);
`);
ensureColumn('history', 'revision_id', 'revision_id INTEGER');

// A local copy of the jacket, so the grid is not a dozen third-party requests
// and the shelf still renders when Open Library is slow. NULL means "not tried",
// '' means "tried and gave up", a filename means the file is under /data/covers.
ensureColumn('books', 'cover_local', 'cover_local TEXT');

// A failed poll is usually the network, not a broken release: remember how many
// times a download has been tried and when it may be tried again.
ensureColumn('queue', 'attempts', 'attempts INTEGER NOT NULL DEFAULT 0');
ensureColumn('queue', 'next_attempt_at', 'next_attempt_at TEXT');

// Indexer health, so a broken indexer is visible instead of just quiet.
ensureColumn('indexers', 'last_ok_at', 'last_ok_at TEXT');
ensureColumn('indexers', 'last_failed_at', 'last_failed_at TEXT');
ensureColumn('indexers', 'last_error', 'last_error TEXT');
ensureColumn('indexers', 'fail_count', 'fail_count INTEGER NOT NULL DEFAULT 0');
// An indexer that keeps failing is switched off instead of being queried forever.
ensureColumn('indexers', 'quarantined_at', 'quarantined_at TEXT');
ensureColumn('indexers', 'quarantine_reason', 'quarantine_reason TEXT');

// A synced indexer remembers which Prowlarr indexer it stands for, so a sync
// updates rows instead of duplicating them.
ensureColumn('indexers', 'prowlarr_id', 'prowlarr_id INTEGER');

// Per-author behaviour: the profile to reach for, where their books live, and how
// much of the bibliography is wanted. `all` keeps the old "monitor everything".
ensureColumn('authors', 'quality_profile_id', 'quality_profile_id INTEGER');
ensureColumn('authors', 'root_folder_id', 'root_folder_id INTEGER');
ensureColumn('authors', 'monitor_policy', "monitor_policy TEXT NOT NULL DEFAULT 'all'");

// Release profiles can be scoped to an author or a book instead of applying to
// every search. NULL keeps the old behaviour: all enabled profiles apply.
ensureColumn('authors', 'release_profile_id', 'release_profile_id INTEGER');

// Scheduled refresh: when the bibliography was last pulled, so a daily worker
// notices an author published something new.
ensureColumn('authors', 'last_refresh_at', 'last_refresh_at TEXT');

// Per-book overrides of the same choices, plus the media type: audiobooks are a
// separate shelf with their own folder and formats, and one edition may be
// pinned so refreshes stop moving the book between printings.
ensureColumn('books', 'quality_profile_id', 'quality_profile_id INTEGER');
ensureColumn('books', 'root_folder_id', 'root_folder_id INTEGER');
ensureColumn('books', 'release_profile_id', 'release_profile_id INTEGER');
ensureColumn('books', 'media_type', "media_type TEXT NOT NULL DEFAULT 'ebook'");
ensureColumn('books', 'edition_key', 'edition_key TEXT');

// What a release has to clear before it is worth grabbing. Zero means no limit.
ensureColumn('indexers', 'min_seeders', 'min_seeders INTEGER NOT NULL DEFAULT 0');
ensureColumn('indexers', 'max_age_days', 'max_age_days INTEGER NOT NULL DEFAULT 0');
ensureColumn('indexers', 'max_size_mb', 'max_size_mb INTEGER NOT NULL DEFAULT 0');
ensureColumn('indexers', 'categories_audiobook', "categories_audiobook TEXT NOT NULL DEFAULT ''");
// Indexers can send their releases to a specific client; useful when one client
// is behind a VPN and another is not.
ensureColumn('indexers', 'client_id', 'client_id INTEGER');

// ---------- profiles, roots, mappings, editions, notifications ----------
db.exec(`
CREATE TABLE IF NOT EXISTS quality_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  formats TEXT NOT NULL DEFAULT 'epub,mobi,azw3,pdf',
  cutoff TEXT NOT NULL DEFAULT 'epub',
  upgrade_allowed INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS root_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL DEFAULT 'ebook',
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS path_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  local_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS notification_targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT,
  token TEXT,
  events TEXT NOT NULL DEFAULT '*',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_editions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  title TEXT,
  publisher TEXT,
  publish_date TEXT,
  page_count INTEGER,
  isbn TEXT,
  language TEXT,
  cover_url TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(book_id, source_key)
);

CREATE TABLE IF NOT EXISTS release_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  required TEXT NOT NULL DEFAULT '',
  excluded TEXT NOT NULL DEFAULT '',
  preferred TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`);

// Long jobs (the metadata backfill) live in the database so a restart during a
// four-hour run resumes instead of forgetting it.
db.exec(`
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'idle',
  total INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  embedded INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT
);
`);

// Files that appeared in downloads without Shelfarr grabbing them. A clear match
// is filed automatically; the rest wait here for a person.
db.exec(`
CREATE TABLE IF NOT EXISTS review_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL DEFAULT 0,
  format TEXT,
  discovered_at TEXT NOT NULL,
  dismissed_at TEXT
);
`);
// Why automatic import refused a file. The review screen shows it, so a person
// can fix the cause without reading the container log.
ensureColumn('review_queue', 'auto_error', 'auto_error TEXT');

// `grabDelay` was stored and editable but read by nothing; it is gone for good.
db.exec("DELETE FROM settings WHERE key = 'grabDelay'");

// The first series pass asked only the work record, which often has no series,
// so books were marked done with nothing. Ask those once more: the printings
// usually know. The flag keeps this from repeating on every boot.
if (!get("SELECT value FROM settings WHERE key = 'seriesRecheck'")) {
  run("UPDATE books SET series_checked = 0 WHERE series_checked = 1 AND TRIM(COALESCE(series, '')) = ''");
  run("INSERT INTO settings(key, value) VALUES('seriesRecheck', ?)", now());
}

// Series names arrive from many printings, so one series is stored as
// "Covenant", "Covenant series" and "Covenant / Jennifer L. Armentrout".
// Tidying the stored names merges those groups instead of splitting them.
const storedSeries = all("SELECT DISTINCT series FROM books WHERE series IS NOT NULL AND series <> ''")
  .map((row) => row.series);
const knownSeries = new Set(storedSeries.map((name) => cleanSeriesName(name).toLowerCase()));
for (const raw of storedSeries) {
  let target = cleanSeriesName(raw);
  // "A Wicked Trilogy" is the same series as "Wicked Trilogy" when both exist.
  const bare = target.replace(/^(?:a|an)\s+/i, '');
  if (bare !== target && knownSeries.has(bare.toLowerCase())) target = bare;
  // "Dark Elements, Band 1" is volume 1 of "Dark Elements".
  const volume = /^(.*?)[,\s]+(?:band|bd\.?|vol\.?|volume|book|tome|tomo|libro|part|teil)\.?\s*(\d+(?:\.\d+)?)$/i.exec(target);
  if (volume) {
    run('UPDATE books SET series = ?, series_index = ? WHERE series = ?', volume[1], volume[2], raw);
  } else if (target !== raw) {
    run('UPDATE books SET series = ? WHERE series = ?', target, raw);
  }
}
}
migrate();

/**
 * A book used to hold exactly one file, enforced by UNIQUE on book_id. Keeping an
 * EPUB next to a MOBI — and every track of an audiobook — needs one row per file,
 * so the table is rebuilt once around the path.
 */
function allowMultipleFiles() {
  const row = get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'book_files'");
  if (!row) return;
  const single = /book_id INTEGER NOT NULL UNIQUE/i.test(row.sql);
  const byFormat = /UNIQUE\s*\(\s*book_id\s*,\s*format\s*\)/i.test(row.sql);
  if (!single && !byFormat) return;
  db.exec(`
    CREATE TABLE book_files_multi (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      format TEXT,
      quality TEXT,
      added_at TEXT NOT NULL,
      UNIQUE(book_id, path)
    );
    INSERT OR IGNORE INTO book_files_multi(id, book_id, path, size, format, quality, added_at)
      SELECT id, book_id, path, size, format, quality, added_at FROM book_files;
    DROP TABLE book_files;
    ALTER TABLE book_files_multi RENAME TO book_files;
  `);
}

/** Closest thing to a migration for the new tables: one usable default each. */
function seedLibraryDefaults() {
  if (!get('SELECT id FROM quality_profiles LIMIT 1')) {
    const settings = getSettings();
    run(
      'INSERT INTO quality_profiles(name, formats, cutoff, upgrade_allowed, is_default, created_at) VALUES(?,?,?,?,?,?)',
      'Default', settings.preferredFormat || 'epub,mobi,azw3,pdf', settings.cutoffFormat || 'epub', 1, 1, now()
    );
  }
  if (!get('SELECT id FROM root_folders LIMIT 1')) {
    run('INSERT INTO root_folders(path, media_type, is_default, created_at) VALUES(?,?,?,?)',
      getSettings().rootFolder || paths.library, 'ebook', 1, now());
  }
}

allowMultipleFiles();

// ---------- settings ----------
const DEFAULTS = {
  rootFolder: paths.library,
  downloadsFolder: paths.downloads,
  namingTemplate: '{Author}/{Title} ({Year})',
  // move | hardlink | copy. Hardlinks let a torrent keep seeding the file it
  // already has; copy keeps the download even when a link is impossible.
  importMode: 'move',
  // A finished download whose name clearly names one book is filed on its own.
  // A file with any doubt still waits on the review screen.
  autoImportDownloads: 'true',
  preferredFormat: 'epub,mobi,azw3,pdf',
  autoSearch: 'true',
  autoSearchInterval: '60',
  autoSearchRetryHours: '24',
  // Hours between checks of an author's bibliography; 0 switches it off.
  refreshIntervalHours: '24',
  cutoffFormat: 'epub',
  notifyWebhook: '',
  notifyEmail: '',
  smtpHost: '',
  smtpPort: '587',
  smtpUser: '',
  smtpPass: '',
  smtpFrom: '',
  kindleEmail: '',
  opdsToken: '',
  // Shown in General settings so other apps can be pointed at Shelfarr without
  // minting a token first. Stored as written because it has to be shown again.
  apiKey: '',
  // The indexers Prowlarr pushes when Shelfarr is added to it as a Readarr app.
  // Kept as JSON so its sync recognises what it already sent; Shelfarr searches
  // Prowlarr directly, never these rows.
  readarrIndexers: '',
  notifyOnGrab: 'true',
  notifyOnImport: 'true',
  notifyOnFailure: 'true',
  notifyOnUpgrade: 'true',
  backupFolder: '',
  backupKeep: '7',
  backupIntervalHours: '24',
  lastBackupAt: '',
  prowlarrUrl: '',
  prowlarrApiKey: '',
  googleBooksKey: '',
  hardcoverApiKey: '',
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

export function logEvent(eventType, title, message, bookId = null, revisionId = null) {
  run(
    'INSERT INTO history(book_id, event_type, title, message, revision_id, created_at) VALUES(?,?,?,?,?,?)',
    bookId, eventType, title || '', message || '', revisionId, now()
  );
  return Number(get('SELECT last_insert_rowid() AS id').id);
}

// ---------- users and sessions ----------
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    role: row.role,
    createdAt: row.created_at,
    passwordHash: row.password_hash,
  };
}

export function countUsers() {
  return get('SELECT COUNT(*) AS n FROM users').n;
}

export function findUserByEmail(email) {
  return mapUser(get('SELECT * FROM users WHERE lower(email) = lower(?)', String(email)));
}

export function findUserByUsername(username) {
  return mapUser(get('SELECT * FROM users WHERE lower(username) = lower(?)', String(username).trim()));
}

/** Sign-in lookup: the username or the email address both identify an account. */
export function findUserByLogin(identifier) {
  const value = String(identifier ?? '').trim();
  if (!value) return null;

  return mapUser(
    get(
      'SELECT * FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)',
      value,
      value
    )
  );
}

export function findUserById(id) {
  return mapUser(get('SELECT * FROM users WHERE id = ?', Number(id)));
}

export function createUser({ email, username, password, role = 'user' }) {
  const cleanEmail = String(email).trim().toLowerCase();
  const info = run(
    'INSERT INTO users(email, username, password_hash, role, created_at) VALUES(?,?,?,?,?)',
    cleanEmail,
    String(username).trim(),
    hashPassword(String(password ?? '')),
    role,
    now()
  );
  return findUserById(Number(info.lastInsertRowid));
}

/** Creates the very first account, which is always the administrator. */
export function createFirstAdmin({ email, username, password }) {
  if (countUsers() > 0) throw new Error('Setup is already complete');

  const cleanEmail = String(email ?? '').trim();
  const cleanName = String(username ?? '').trim() || cleanEmail.split('@')[0];

  const fail = (status, message) => {
    const error = new Error(message);
    error.status = status;
    return error;
  };

  if (!cleanEmail) throw fail(400, 'Email is required');
  if (!EMAIL_PATTERN.test(cleanEmail)) throw fail(400, 'Enter a valid email address');
  if (String(password ?? '').length < 6) throw fail(400, 'Password must be at least 6 characters');
  if (cleanName.length < 2) throw fail(400, 'Username must be at least 2 characters');
  if (findUserByEmail(cleanEmail)) throw fail(409, 'That email is already registered');
  if (findUserByUsername(cleanName)) throw fail(409, 'That username is taken');

  return createUser({ email: cleanEmail, username: cleanName, password: String(password ?? ''), role: 'admin' });
}

export function updateUserPassword(id, password) {
  run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(String(password ?? '')), Number(id));
}

/** Promotes a viewer or demotes an administrator; the route guards the last admin. */
export function updateUserRole(id, role) {
  run('UPDATE users SET role = ? WHERE id = ?', role === 'admin' ? 'admin' : 'user', Number(id));
}

export function insertSession(token, userId, expiresAt) {
  run(
    'INSERT INTO sessions(token, user_id, created_at, expires_at) VALUES(?,?,?,?)',
    String(token),
    Number(userId),
    now(),
    String(expiresAt)
  );
}

export function sessionUser(token) {
  return mapUser(
    get(
      `SELECT u.* FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ? AND s.expires_at > ?`,
      String(token),
      now()
    )
  );
}

export function deleteSession(token) {
  run('DELETE FROM sessions WHERE token = ?', String(token));
}

export function deleteOtherSessions(userId, keepToken) {
  return Number(
    run('DELETE FROM sessions WHERE user_id = ? AND token != ?', Number(userId), String(keepToken)).changes
  );
}

export function deleteExpiredSessions() {
  return Number(run('DELETE FROM sessions WHERE expires_at <= ?', now()).changes);
}

// ---------- first run ----------
function seed() {
  const count = get('SELECT COUNT(*) AS n FROM settings').n;
  if (count === 0) setSettings(DEFAULTS);
  // Profiles and roots are defaults built from settings, so they can only be
  // created once DEFAULTS is initialised — not during migrate().
  seedLibraryDefaults();

  // Optional hands-off bootstrap. Without ADMIN_PASSWORD the database stays
  // empty and /setup creates the first administrator in the browser.
  const adminPassword = String(process.env.ADMIN_PASSWORD ?? '');
  if (countUsers() === 0 && adminPassword) {
    createUser({
      email: String(process.env.ADMIN_EMAIL ?? '').trim() || 'admin@shelfarr.local',
      username: String(process.env.ADMIN_USERNAME ?? '').trim() || 'admin',
      password: adminPassword,
      role: 'admin',
    });
  }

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

/**
 * Folds the write-ahead log back into the database file. Called on shutdown so a
 * stop never leaves a `.db-wal` that a later copy or mount could lose.
 */
export function checkpointDatabase() {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    return true;
  } catch (err) {
    console.error('[db] could not checkpoint the write-ahead log:', err.message);
    return false;
  }
}

/** Closes the handle so the file can be replaced by a restore. */
export function closeDatabase() {
  try { db.close(); } catch { /* already closed */ }
}

/** Reopens the database in place, re-applying the schema and migrations. */
export function reopenDatabase() {
  closeDatabase();
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  migrate();
  seed();
  return db;
}

// ---------- API tokens ----------
const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');

/**
 * Every scope a token may hold. `read` and `full` are the original pair. The two
 * named permissions let another app search and ask for books without becoming
 * an administrator: `search:read` reads the catalogue, `requests:write` adds a
 * book to the library or monitors one.
 */
export const TOKEN_SCOPES = ['read', 'full', 'search:read', 'requests:write', 'search:read,requests:write'];

/** Clamps any stored or posted scope to one this build understands. */
export function normalizeTokenScope(scope) {
  const value = String(scope ?? '').trim().toLowerCase();
  if (TOKEN_SCOPES.includes(value)) return value;
  const parts = value.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.includes('full')) return 'full';
  const named = ['search:read', 'requests:write'].filter((perm) => parts.includes(perm));
  if (named.length && !parts.includes('read')) return named.join(',');
  return 'read';
}

/** The words the UI and the log use for a scope. */
export function scopeLabel(scope) {
  switch (normalizeTokenScope(scope)) {
    case 'full': return 'read/write';
    case 'search:read': return 'search only';
    case 'requests:write': return 'request only';
    case 'search:read,requests:write': return 'search and request';
    default: return 'read only';
  }
}

/** Creates a token and stores it, so Settings can show it again later. */
export function createApiToken({ name, scope = 'read', createdBy = null }) {
  const token = `shr_${randomBytes(24).toString('base64url')}`;
  run('INSERT INTO api_tokens(name, token_hash, token, scope, created_at, created_by) VALUES(?,?,?,?,?,?)',
    String(name), hashToken(token), token, normalizeTokenScope(scope), now(), createdBy);
  return token;
}

/** Changes what an existing token may do. The secret itself never changes. */
export function updateApiTokenScope(id, scope) {
  const value = normalizeTokenScope(scope);
  return Number(run('UPDATE api_tokens SET scope = ? WHERE id = ?', value, Number(id)).changes);
}

export function listApiTokens() {
  return all('SELECT id, name, token, scope, created_at, last_used_at FROM api_tokens ORDER BY id');
}

export function findApiToken(token) {
  const value = String(token || '');
  if (!value.startsWith('shr_')) return null;
  return get('SELECT * FROM api_tokens WHERE token_hash = ?', hashToken(value)) || null;
}

export function touchApiToken(id) {
  run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), Number(id));
}

export function deleteApiToken(id) {
  return Number(run('DELETE FROM api_tokens WHERE id = ?', Number(id)).changes);
}

/** The key General settings shows; created on first read so it always exists. */
export function appApiKey() {
  const existing = String(getSettings().apiKey ?? '').trim();
  return existing || rotateAppApiKey();
}

/** Replaces the stored key; the previous one stops working immediately. */
export function rotateAppApiKey() {
  const key = `shr_app_${randomBytes(24).toString('base64url')}`;
  setSettings({ apiKey: key });
  return key;
}

export function defaultSettings() {
  return DEFAULTS;
}
