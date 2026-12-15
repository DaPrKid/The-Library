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

const { run, get, now, getSettings, setSettings } = await import('../server/db.js');
const { scanDownloadsForReview, pendingReview, dismissReview, autoImportDownloads } = await import('../server/review.js');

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

test('a clear download is filed without a person', async () => {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'OL9A', 'Clear Author', 'Author, Clear', '', '', 1, '', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    authorId, 'OL9W', 'Clear Book', 'clear book', '2003-01-01', '', '', 0, 'wanted', now()
  ).lastInsertRowid);

  const file = path.join(downloads, 'Clear Author - Clear Book.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'text');
  settled(file);

  // No network in tests: the watcher gets the files the candidate scan would
  // have returned, with the target it was sure about.
  const mtimeMs = fs.statSync(file).mtimeMs;
  const list = async () => ({
    files: [{ path: file, paths: [file], confident: true, target: { bookId }, mtimeMs }],
  });

  const result = await autoImportDownloads({ minAgeMs: 0, list });
  assert.equal(result.imported, 1);

  const stored = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(stored, 'the file is recorded on the book');
  assert.ok(fs.existsSync(stored.path), 'and sits in the library folder');
  assert.equal(path.resolve(stored.path).startsWith(path.resolve(getSettings().rootFolder)), true);
  assert.equal(fs.existsSync(file), false, 'the download is gone');
  assert.equal(pendingReview().some((row) => row.path === path.resolve(file)), false);

  // A second pass finds the download marker and leaves the book alone.
  assert.equal((await autoImportDownloads({ minAgeMs: 0, list })).imported, 0);
});

const autoBook = (name, title, foreignId) => {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    `OL-${foreignId}-A`, name, `${name}, X`, '', '', 1, '', now()
  ).lastInsertRowid);
  return Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    authorId, foreignId, title, title.toLowerCase(), '2004-01-01', '', '', 0, 'wanted', now()
  ).lastInsertRowid);
};

const autoDownload = (name) => {
  const file = path.join(downloads, 'modes', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'book data');
  settled(file);
  return file;
};

const autoList = (file, bookId) => async () => ({
  files: [{ path: file, paths: [file], confident: true, target: { bookId }, mtimeMs: fs.statSync(file).mtimeMs }],
});

test('a copy keeps the download so a torrent can keep seeding', async () => {
  setSettings({ importMode: 'copy' });
  const bookId = autoBook('Copy Author', 'Copy Book', 'OL-COPY');
  const file = autoDownload('Copy Author - Copy Book.epub');

  const result = await autoImportDownloads({ minAgeMs: 0, list: autoList(file, bookId) });
  assert.equal(result.imported, 1);

  const stored = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(fs.existsSync(stored.path), 'the book is on the shelf');
  assert.ok(fs.existsSync(file), 'and the download is still there');
  assert.notEqual(fs.statSync(stored.path).ino, fs.statSync(file).ino, 'copy is a second file');
  assert.equal(fs.readFileSync(file, 'utf8'), 'book data');

  setSettings({ importMode: 'move' });
});

test('a hardlink leaves one file the torrent and the shelf share', async () => {
  setSettings({ importMode: 'hardlink' });
  const bookId = autoBook('Link Author', 'Link Book', 'OL-LINK');
  const file = autoDownload('Link Author - Link Book.epub');

  const result = await autoImportDownloads({ minAgeMs: 0, list: autoList(file, bookId) });
  assert.equal(result.imported, 1);

  const stored = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(fs.existsSync(stored.path), 'the book is on the shelf');
  assert.ok(fs.existsSync(file), 'and the torrent keeps its file');
  assert.equal(fs.statSync(stored.path).ino, fs.statSync(file).ino);
  assert.equal(fs.statSync(file).nlink, 2);

  setSettings({ importMode: 'move' });
});

test('a file already on the review list is imported unless dismissed', async () => {
  const booked = autoBook('Queued Author', 'Queued Book', 'OL-QUEUED');
  const waiting = autoDownload('Queued Author - Queued Book.epub');
  const refused = autoDownload('Queued Author - Refused Book.epub');

  await scanDownloadsForReview({ minAgeMs: 0 });
  const waitingRow = pendingReview().find((row) => row.path === path.resolve(waiting));
  const refusedRow = pendingReview().find((row) => row.path === path.resolve(refused));
  assert.ok(waitingRow, 'the file is waiting for review');
  assert.ok(refusedRow, 'the other file is waiting too');
  assert.equal(dismissReview(refusedRow.id), true);

  const result = await autoImportDownloads({
    minAgeMs: 0,
    list: async () => ({
      files: [
        { path: waiting, paths: [waiting], confident: true, target: { bookId: booked }, mtimeMs: fs.statSync(waiting).mtimeMs },
        { path: refused, paths: [refused], confident: true, target: { bookId: booked }, mtimeMs: fs.statSync(refused).mtimeMs },
      ],
    }),
  });

  assert.equal(result.imported, 1);
  assert.ok(fs.existsSync(get('SELECT path FROM book_files WHERE book_id = ?', booked).path), 'the clear file is on the shelf');
  assert.equal(fs.existsSync(waiting), false, 'and has left downloads');
  assert.equal(pendingReview().some((row) => row.path === path.resolve(waiting)), false, 'it is no longer waiting');
  assert.ok(fs.existsSync(refused), 'the dismissed file stays where it is');
  assert.ok(pendingReview().some((row) => row.id === refusedRow.id) === false, 'and is not offered again');
});

test('a refused file keeps the reason on the review list', async () => {
  // A path that is not in downloads any more makes the import refuse the file.
  const gone = path.join(downloads, 'Gone Author - Gone Book.epub');
  const result = await autoImportDownloads({
    minAgeMs: 0,
    list: async () => ({
      files: [{ path: gone, paths: [gone], confident: true, target: { bookId: 1 }, mtimeMs: 1 }],
    }),
  });

  assert.equal(result.imported, 0);
  assert.equal(result.failed, 1);
  const row = pendingReview().find((entry) => entry.path === path.resolve(gone));
  assert.ok(row, 'the file is on the review list');
  assert.match(row.auto_error, /no longer in downloads/i);
});

test('a file still growing stays in downloads until two looks agree', async () => {
  const bookId = autoBook('Growing Author', 'Growing Book', 'OL-GROW');
  const file = path.join(downloads, 'growing', 'Growing Author - Growing Book.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'part one');

  const list = async () => ({
    files: [{ path: file, paths: [file], confident: true, target: { bookId }, mtimeMs: fs.statSync(file).mtimeMs }],
  });

  // Fresh from the client: not quiet long enough to be finished.
  assert.equal((await autoImportDownloads({ minAgeMs: 5_000, list })).imported, 0);
  assert.equal(fs.existsSync(file), true);

  // More bytes arrive and the file then goes quiet.
  fs.appendFileSync(file, ' and the rest');
  settled(file);
  assert.equal((await autoImportDownloads({ minAgeMs: 5_000, list })).imported, 0,
    'a file that changed since the last look is still arriving');

  // The next look sees the same file and files it.
  const result = await autoImportDownloads({ minAgeMs: 5_000, list });
  assert.equal(result.imported, 1);
  assert.ok(fs.existsSync(get('SELECT path FROM book_files WHERE book_id = ?', bookId).path), 'the book is on the shelf');
  assert.equal(fs.existsSync(file), false, 'and has left downloads');
});

test('a doubt, or a file still being written, still waits for a person', async () => {
  const unsure = path.join(downloads, 'Maybe - Nobody Knows.epub');
  const fresh = path.join(downloads, 'Fresh - Clear Author.epub');
  fs.mkdirSync(path.dirname(unsure), { recursive: true });
  fs.writeFileSync(unsure, 'x');
  fs.writeFileSync(fresh, 'x');

  const list = async () => ({
    files: [
      { path: unsure, paths: [unsure], confident: false, target: null, mtimeMs: fs.statSync(unsure).mtimeMs },
      { path: fresh, paths: [fresh], confident: true, target: { bookId: 1 }, mtimeMs: fs.statSync(fresh).mtimeMs },
    ],
  });

  const result = await autoImportDownloads({ minAgeMs: 600_000, list });
  assert.equal(result.imported, 0);
  assert.equal(fs.existsSync(unsure), true);
  assert.equal(fs.existsSync(fresh), true);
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
