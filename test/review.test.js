import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-review-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now, getSettings } = await import('../server/db.js');
const { scanDownloadsForReview, pendingReview, dismissReview } = await import('../server/review.js');

const downloads = getSettings().downloadsFolder;
const settled = (file) => {
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(file, old, old);
};

test('a settled file nothing owns lands in the review queue', async () => {
  const file = path.join(downloads, 'arrived', 'Old Book - Some Author.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  settled(file);

  const result = await scanDownloadsForReview({ minAgeMs: 0 });
  assert.equal(result.added, 1);

  const pending = pendingReview();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].guess.title, 'Old Book');
  assert.equal(pending[0].guess.author, 'Some Author');
});

test('a file still being written is left alone', async () => {
  const file = path.join(downloads, 'arrived', 'Fresh - Author Name.epub');
  fs.writeFileSync(file, 'x');

  const result = await scanDownloadsForReview({ minAgeMs: 600_000 });
  assert.equal(result.added, 0);
  assert.equal(pendingReview().some((row) => row.path === path.resolve(file)), false);
});

test('importing or deleting a file takes it out of the queue', async () => {
  const pending = pendingReview()[0];
  assert.ok(pending);

  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'OL8A', 'Some Author', 'Author, Some', '', '', 1, '', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    authorId, 'OL8W', 'Old Book', 'old book', '2001-01-01', '', '', 0, 'available', now()
  ).lastInsertRowid);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, pending.path, 1, 'epub', 'scanned', now());

  await scanDownloadsForReview({ minAgeMs: 0 });
  assert.equal(pendingReview().some((entry) => entry.path === pending.path), false);
});

test('a dismissed file is not offered again', async () => {
  const file = path.join(downloads, 'arrived', 'Ignored - Nobody Here.epub');
  fs.writeFileSync(file, 'x');
  settled(file);

  await scanDownloadsForReview({ minAgeMs: 0 });
  const row = pendingReview().find((entry) => entry.path === path.resolve(file));
  assert.ok(row, 'the file was not queued');

  assert.equal(dismissReview(row.id), true);
  assert.equal(pendingReview().some((entry) => entry.id === row.id), false);

  // The watcher keeps the dismissal instead of re-adding the file.
  await scanDownloadsForReview({ minAgeMs: 0 });
  assert.equal(pendingReview().some((entry) => entry.path === path.resolve(file)), false);
  assert.equal(get('SELECT dismissed_at FROM review_queue WHERE id = ?', row.id) !== null, true);
});
