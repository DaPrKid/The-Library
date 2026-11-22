import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-persist-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const db = await import('../server/db.js');
const { persistenceReport, persistenceWarning } = await import('../server/persistence.js');
const { run, get, now, shutdownDatabase, reopenDatabase, dbPath } = db;

test('the database waits instead of failing immediately when it is busy', () => {
  const row = get('PRAGMA busy_timeout');
  const value = Number(Object.values(row)[0]);
  assert.equal(value, 5000);
});

test('health storage report sees the writable directories', () => {
  const report = persistenceReport();
  assert.equal(report.ok, true);
  assert.equal(report.database, 'ok');
  assert.equal(report.data.writable, true);
  assert.equal(report.library.writable, true);
  assert.equal(report.downloads.writable, true);
  assert.equal(report.inDocker, false);
  assert.equal(persistenceWarning(), '');
});

test('shutdown checkpoints the database and a reopen still has the row', () => {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    'OL-KEEP', 'Kept Author', 'Author, Kept', now()
  ).lastInsertRowid);
  run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at) VALUES(?,?,?,?,1,?,?)',
    authorId, 'OL-KEEP-BOOK', 'Kept Book', 'kept book', 'wanted', now()
  );

  shutdownDatabase();
  const wal = `${dbPath}-wal`;
  if (fs.existsSync(wal)) assert.equal(fs.statSync(wal).size, 0);

  reopenDatabase();
  assert.equal(get("SELECT title FROM books WHERE foreign_id = 'OL-KEEP-BOOK'").title, 'Kept Book');
  // A second shutdown, as when SIGTERM is delivered twice, must not throw.
  assert.doesNotThrow(() => shutdownDatabase());
  reopenDatabase();
});
