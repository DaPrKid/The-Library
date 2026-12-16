import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-queue-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { importRelease, retryDelayMs } = await import('../server/queue.js');

const { run, get, now, getSettings, setSettings } = db;

function seedBook(title = 'The Long Earth') {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    `A-${Math.random()}`, 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    authorId, `W-${Math.random()}`, title, title.toLowerCase(), '2012-01-01', '', '', 1, 'wanted', now()
  ).lastInsertRowid);
  return bookId;
}

function queueRow(bookId, guid = `guid-${Math.random()}`) {
  const id = Number(run(
    `INSERT INTO queue(book_id, book_title, author_name, title, indexer_id, client_id, size, download_url, guid, format, progress, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    bookId, 'The Long Earth', 'Terry Pratchett', 'release.epub', 0, null, 0, 'http://example.test/x', guid, 'epub', 100, 'downloading', now(), now()
  ).lastInsertRowid);
  return { id, book_id: bookId, guid };
}

const downloads = () => getSettings().downloadsFolder;

test('import moves the file out of downloads and leaves no copy behind', async () => {
  const bookId = seedBook('Move Me');
  const source = path.join(downloads(), 'move-release', 'book.epub');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'epub bytes');

  await importRelease(queueRow(bookId), source, 'epub');

  assert.equal(fs.existsSync(source), false, 'the download was left behind');
  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.equal(file.path, path.join(getSettings().rootFolder, 'Terry Pratchett', 'Move Me (2012).epub'));
  assert.ok(fs.existsSync(file.path));
  assert.equal(fs.existsSync(path.dirname(source)), false, 'the emptied release folder should be pruned');
});

test('import unpacks a zip, moves the book and removes the archive', async () => {
  const bookId = seedBook('Zipped Book');
  const archive = path.join(downloads(), 'zip-release', 'bundle.zip');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, Buffer.from(zipSync({
    'Book/zipped.epub': strToU8('epub bytes'),
    'Book/cover.jpg': strToU8('not a book'),
  })));

  await importRelease(queueRow(bookId), archive, 'epub');

  assert.equal(fs.existsSync(archive), false, 'the archive should be gone once unpacked');
  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.match(file.path, /Zipped Book \(2012\)\.epub$/);
  assert.ok(fs.existsSync(file.path));
  assert.equal(fs.existsSync(path.dirname(archive)), false);
});

test('import clears only the imported file, never other downloads', async () => {
  const bookId = seedBook('Shelf Safe');
  const folder = path.join(downloads(), 'shared-release');
  const book = path.join(folder, 'book.epub');
  const notes = path.join(folder, 'notes.txt');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(book, 'epub bytes');
  fs.writeFileSync(notes, 'keep me');

  await importRelease(queueRow(bookId), book, 'epub');

  assert.equal(fs.existsSync(book), false);
  assert.equal(fs.existsSync(notes), true, 'an unrelated file was deleted');
  assert.equal(fs.existsSync(folder), true);
});

test('a multi-book archive fills every waiting book and keeps what it cannot match', async () => {
  const primaryId = seedBook('Pack Primary');
  const secondId = seedBook('Pack Second');
  const archive = path.join(downloads(), 'pack-release', 'pack.zip');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, Buffer.from(zipSync({
    'Pack Primary.epub': strToU8('one'),
    'Pack Second.epub': strToU8('two'),
    'Nobody Knows This (1999).epub': strToU8('three'),
  })));

  await importRelease(queueRow(primaryId), archive, 'epub');

  const first = get('SELECT path FROM book_files WHERE book_id = ?', primaryId);
  const second = get('SELECT path FROM book_files WHERE book_id = ?', secondId);
  assert.match(first.path, /Pack Primary \(2012\)\.epub$/);
  assert.match(second.path, /Pack Second \(2012\)\.epub$/);
  assert.ok(fs.existsSync(first.path));
  assert.ok(fs.existsSync(second.path));
  assert.equal(fs.existsSync(archive), false, 'the unpacked archive should be gone');

  // The file nobody claimed belongs to a book the library does not have yet, so
  // it is kept where the person can see it rather than deleted with the archive.
  const kept = fs.readdirSync(path.join(downloads(), '_unmatched'), { recursive: true })
    .map(String).filter((name) => name.endsWith('Nobody Knows This (1999).epub'));
  assert.equal(kept.length, 1);
});

test('hardlink mode keeps the zip archive for seeding and removes only the scratch folder', async () => {
  setSettings({ importMode: 'hardlink' });
  try {
    const bookId = seedBook('Zipped Seed');
    const folder = path.join(downloads(), 'zip-seed');
    const archive = path.join(folder, 'bundle.zip');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(archive, Buffer.from(zipSync({ 'seeded.epub': strToU8('epub bytes') })));

    await importRelease(queueRow(bookId), archive, 'epub');

    assert.ok(fs.existsSync(archive), 'the archive stays in downloads for seeding');
    const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
    assert.ok(fs.existsSync(file.path), 'the book is on the shelf');
    assert.equal(fs.readdirSync(folder).some((name) => name.startsWith('.shelfarr-extract')), false,
      'the scratch folder is still cleaned up');
  } finally {
    setSettings({ importMode: 'move' });
  }
});

test('retry delays grow and are capped', () => {
  assert.equal(retryDelayMs(1), 60_000);
  assert.equal(retryDelayMs(2), 120_000);
  assert.ok(retryDelayMs(5) > retryDelayMs(3));
  assert.equal(retryDelayMs(50), 30 * 60_000);
});
