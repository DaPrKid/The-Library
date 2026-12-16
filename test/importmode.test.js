import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-importmode-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { importRelease } = await import('../server/queue.js');
const { placeFile } = await import('../server/paths.js');
const { embedBookMetadata } = await import('../server/embed.js');
const { setSettings, getSettings, run, get, now } = await import('../server/db.js');

const downloads = process.env.DOWNLOADS_PATH;
const books = process.env.LIBRARY_PATH;
fs.mkdirSync(downloads, { recursive: true });
fs.mkdirSync(books, { recursive: true });

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'author-terry', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

let counter = 0;
const addBook = (title) => Number(run(
  'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  authorId, `work-${title}-${counter}`, title, title.toLowerCase(), '2012-06-21', '', '', 1, 'wanted', now()
).lastInsertRowid);
counter += 1;

const queueRow = (bookId, title) => {
  const info = run(
    'INSERT INTO queue(book_id, book_title, author_name, title, size, download_url, guid, format, progress, status, added_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    bookId, title, 'Terry Pratchett', title, 0, 'http://example.test/book', `${title}-${Math.random()}`, 'epub', 0, 'downloading', now(), now()
  );
  return get('SELECT * FROM queue WHERE id = ?', Number(info.lastInsertRowid));
};

const download = (name, content) => {
  const full = path.join(downloads, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
};

test('a copy that fails leaves the file it would replace alone', async () => {
  const target = download('replace/Keep Me.epub', 'old data');
  const notAFile = path.join(downloads, 'replace', 'folder-not-a-file');
  fs.mkdirSync(notAFile, { recursive: true });

  await assert.rejects(placeFile(notAFile, target, 'copy'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'old data', 'the old file is untouched');
  assert.equal(fs.readdirSync(path.dirname(target)).some((name) => name.includes('.part-')), false);

  await assert.rejects(placeFile(notAFile, target, 'move'));
  assert.equal(fs.readFileSync(target, 'utf8'), 'old data');
});

test('the default import still moves the file out of downloads', async () => {
  assert.equal(getSettings().importMode, 'move');
  const bookId = addBook('Moving Pictures');
  const source = download('move/Moving Pictures (1990).epub', 'm'.repeat(50));

  await importRelease(queueRow(bookId, 'Moving Pictures'), path.dirname(source), 'epub');

  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(fs.existsSync(file.path), 'the book is on the shelf');
  assert.equal(fs.existsSync(source), false, 'and has left the downloads folder');
});

test('copy mode leaves the download in place for the client', async () => {
  setSettings({ importMode: 'copy' });
  const bookId = addBook('Reaper Man');
  const source = download('copy/Reaper Man (1991).epub', 'c'.repeat(60));

  await importRelease(queueRow(bookId, 'Reaper Man'), path.dirname(source), 'epub');

  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(fs.existsSync(file.path), 'the book is on the shelf');
  assert.ok(fs.existsSync(source), 'the download is still seeding');
  assert.notEqual(fs.statSync(file.path).ino, fs.statSync(source).ino, 'copy is a second file, not a link');
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'c'.repeat(60));
});

test('hardlink mode shares one file between the shelf and the download', async () => {
  setSettings({ importMode: 'hardlink' });
  const bookId = addBook('Soul Music');
  const source = download('hardlink/Soul Music (1994).epub', 'h'.repeat(70));

  await importRelease(queueRow(bookId, 'Soul Music'), path.dirname(source), 'epub');

  const file = get('SELECT * FROM book_files WHERE book_id = ?', bookId);
  assert.ok(fs.existsSync(file.path), 'the book is on the shelf');
  assert.ok(fs.existsSync(source), 'the download is still there');
  // One inode, two names: the library file and the torrent's file are the same data.
  assert.equal(fs.statSync(file.path).ino, fs.statSync(source).ino);
  assert.equal(fs.statSync(source).nlink, 2);
  assert.equal(fs.readFileSync(file.path, 'utf8'), 'h'.repeat(70));

  setSettings({ importMode: 'move' });
});

test('a refused hardlink copies and keeps the download, never moves it', async (t) => {
  const otherFs = '/dev/shm';
  try {
    fs.accessSync(otherFs, fs.constants.W_OK);
  } catch {
    t.skip('no second filesystem to cross');
    return;
  }
  setSettings({ importMode: 'hardlink' });
  const source = download('cross-device/Cross Device (1995).epub', 'x'.repeat(40));
  const target = path.join(otherFs, `shelfarr-cross-${process.pid}-${Date.now()}`, 'Cross Device (1995).epub');
  try {
    const placed = await placeFile(source, target, 'hardlink');
    assert.equal(placed.method, 'copy');
    assert.equal(placed.source, 'kept');
    assert.ok(fs.existsSync(source), 'the download is still there for seeding');
    assert.ok(fs.existsSync(target), 'the book reached the library');
    assert.equal(fs.readFileSync(target, 'utf8'), 'x'.repeat(40));
    assert.notEqual(fs.statSync(source).ino, fs.statSync(target).ino);
  } finally {
    fs.rmSync(path.dirname(target), { recursive: true, force: true });
    setSettings({ importMode: 'move' });
  }
});

test('metadata is not written into a hard-linked file, so the seeding bytes stay as they are', async () => {
  process.env.EMBED_METADATA = '1';
  try {
    const source = download('linked/Original.epub', 'seeding bytes');
    const linked = path.join(downloads, 'linked', 'Library.epub');
    fs.linkSync(source, linked);
    assert.equal(fs.statSync(linked).nlink, 2);

    const result = await embedBookMetadata({ title: 'Linked Book', author_name: 'Some Author' }, linked, { log: false });
    assert.equal(result.embedded, false);
    assert.match(result.reason, /hard-linked/i);
    assert.equal(fs.statSync(linked).nlink, 2, 'still one file with two names');
    assert.equal(fs.readFileSync(source, 'utf8'), 'seeding bytes');
  } finally {
    process.env.EMBED_METADATA = '0';
  }
});
