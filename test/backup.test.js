import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-backup-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { runBackup, verifyBackup, restoreBackup, backupFolder } = await import('../server/backup.js');

const { run, get, now } = db;

function addBook(title) {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    `A-${Math.random()}`, 'Backup Author', 'Author, Backup', '', '', 1, '', now()
  ).lastInsertRowid);
  return Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    authorId, `W-${Math.random()}`, title, title.toLowerCase(), '2020-01-01', '', '', 1, 'wanted', now()
  ).lastInsertRowid);
}

test('a backup verifies, and a restore really replaces the database', async () => {
  addBook('Before Backup');

  const result = await runBackup({ reason: 'test' });
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(result.file));

  const check = verifyBackup(path.basename(result.file));
  assert.equal(check.ok, true, check.error);
  assert.ok(check.books >= 1, 'the verified copy should report its books');

  addBook('After Backup');
  assert.ok(get("SELECT id FROM books WHERE title = 'After Backup'"));

  const restored = await restoreBackup(path.basename(result.file));
  assert.equal(restored.ok, true);
  assert.equal(get("SELECT COUNT(*) AS n FROM books WHERE title = 'After Backup'").n, 0);
  assert.equal(get("SELECT COUNT(*) AS n FROM books WHERE title = 'Before Backup'").n, 1);
  assert.ok(fs.existsSync(path.join(backupFolder(), restored.safety)),
    'the database in use before the restore must be kept');

  // The handle must be usable again after being swapped underneath the server.
  addBook('After Restore');
  assert.ok(get("SELECT id FROM books WHERE title = 'After Restore'"));
});

test('a corrupt copy is refused instead of swapped in', async () => {
  fs.mkdirSync(backupFolder(), { recursive: true });
  fs.writeFileSync(path.join(backupFolder(), 'shelfarr-broken.db'), 'this is not a database');

  const check = verifyBackup('shelfarr-broken.db');
  assert.equal(check.ok, false);
  assert.match(check.error, /not a database|file is not a database|integrity/i);

  await assert.rejects(() => restoreBackup('shelfarr-broken.db'), /cannot be restored/);
  assert.ok(get('SELECT COUNT(*) AS n FROM books').n >= 1, 'the live database must survive a refused restore');
});

test('a name outside the backup folder cannot be resolved', () => {
  assert.throws(() => verifyBackup('../../shelfarr.db'), /not a Shelfarr backup/);
});
