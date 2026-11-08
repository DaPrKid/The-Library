import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-imports-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { translatePath, createMapping, listMappings, deleteMapping } = await import('../server/remotepaths.js');
const { importRelease } = await import('../server/queue.js');
const { listCandidates, applyManualImport, guessFromPath } = await import('../server/manual.js');
const { all, get, run, now } = await import('../server/db.js');
const { buildAudiobookDir } = await import('../server/paths.js');

const downloads = process.env.DOWNLOADS_PATH;
const books = process.env.LIBRARY_PATH;
fs.mkdirSync(downloads, { recursive: true });
fs.mkdirSync(books, { recursive: true });

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'author-terry', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
).lastInsertRowid);

const addBook = (title, mediaType = 'ebook', releaseDate = '2012-06-21') => Number(run(
  'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at, media_type) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  authorId, `work-${title}-${Math.random()}`, title, title.toLowerCase(), releaseDate, '', '', 1, 'wanted', now(), mediaType
).lastInsertRowid);

const queueRow = (bookId, title) => {
  const info = run(
    'INSERT INTO queue(book_id, book_title, author_name, title, size, download_url, guid, format, progress, status, added_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    bookId, title, 'Terry Pratchett', title, 0, 'http://example.test/book', `${title}-${Math.random()}`, 'epub', 0, 'downloading', now(), now()
  );
  return get('SELECT * FROM queue WHERE id = ?', Number(info.lastInsertRowid));
};

const writeFile = (relative, content = 'x'.repeat(32)) => {
  const full = path.join(downloads, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
};

test('a client path is translated through the longest matching mapping', () => {
  const client = Number(run(
    'INSERT INTO clients(name, type, host, port, username, password, category, url_base, enabled, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    'qBittorrent', 'qbittorrent', '127.0.0.1', 8080, '', '', 'shelfarr', '', 1, now()
  ).lastInsertRowid);

  createMapping({ remotePath: '/downloads', localPath: downloads });
  const specific = createMapping({ clientId: client, remotePath: '/downloads/books', localPath: path.join(downloads, 'books') });

  // The client-specific, longer prefix wins over the generic one.
  assert.equal(translatePath(client, '/downloads/books/The Long Earth/file.epub'),
    path.join(downloads, 'books', 'The Long Earth', 'file.epub'));
  // Another client still uses the generic mapping.
  assert.equal(translatePath(null, '/downloads/other/file.epub'), path.join(downloads, 'other', 'file.epub'));
  // Unrelated paths are left alone rather than guessed at.
  assert.equal(translatePath(client, '/mnt/user/downloads/file.epub'), '/mnt/user/downloads/file.epub');
  assert.equal(translatePath(client, '/downloads'), downloads);

  deleteMapping(specific.id);
  assert.equal(translatePath(client, '/downloads/books/file.epub'), path.join(downloads, 'books', 'file.epub'));
  assert.ok(listMappings().length >= 1);
});

test('an EPUB and a MOBI of one release are both kept for the same book', async () => {
  const bookId = addBook('The Long Earth');
  const dirPath = path.join(downloads, 'multi');
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'The Long Earth (2012).epub'), 'e'.repeat(40));
  fs.writeFileSync(path.join(dirPath, 'The Long Earth (2012).mobi'), 'm'.repeat(60));

  await importRelease(queueRow(bookId, 'The Long Earth'), dirPath, 'epub');

  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY format', bookId);
  assert.equal(files.length, 2, 'both formats are on the shelf');
  assert.deepEqual(files.map((row) => row.format), ['epub', 'mobi']);
  for (const file of files) assert.ok(fs.existsSync(file.path), `${file.path} exists`);
  assert.match(files[0].path, /The Long Earth \(2012\)\.epub$/);
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'available');
  // The download folder is tidied away once it is empty.
  assert.equal(fs.existsSync(dirPath), false);
});

test('a multi-track audiobook becomes one folder of tracks under the audio root', async () => {
  const audioRoot = path.join(dir, 'audio');
  run("UPDATE root_folders SET is_default = 0 WHERE media_type = 'audiobook'");
  run('INSERT INTO root_folders(path, media_type, is_default, created_at) VALUES(?,?,?,?)', audioRoot, 'audiobook', 1, now());
  const bookId = addBook('Guards! Guards!', 'audiobook', '1989-11-10');

  const dirPath = path.join(downloads, 'guards');
  fs.mkdirSync(dirPath, { recursive: true });
  fs.writeFileSync(path.join(dirPath, 'Guards! Guards! - 01.mp3'), 'a'.repeat(30));
  fs.writeFileSync(path.join(dirPath, 'Guards! Guards! - 02.mp3'), 'b'.repeat(30));

  await importRelease(queueRow(bookId, 'Guards! Guards!'), dirPath, 'mp3');

  const files = all('SELECT * FROM book_files WHERE book_id = ? ORDER BY path', bookId);
  assert.equal(files.length, 2, 'each track is its own row');
  const expectedDir = buildAudiobookDir(get('SELECT * FROM books WHERE id = ?', bookId), { name: 'Terry Pratchett' });
  assert.equal(path.dirname(files[1].path), expectedDir);
  assert.ok(expectedDir.startsWith(audioRoot), 'the audiobook root is used, not the ebook one');
  assert.match(files[1].path, /- 02\.mp3$/);
  assert.ok(files.every((file) => fs.existsSync(file.path)));
});

test('manual import lists an unknown file with suggestions and imports it', async () => {
  const bookId = addBook('Small Gods', 'ebook', '1992-05-01');
  const file = writeFile('Terry Pratchett - Small Gods (1992).epub');

  const listing = await listCandidates();
  const candidate = listing.files.find((row) => row.path === file);
  assert.ok(candidate, 'the file is listed');
  assert.equal(candidate.format, 'epub');
  assert.ok(candidate.suggestions.some((row) => row.id === bookId), 'the book is suggested');
  assert.deepEqual(guessFromPath(file, downloads), { title: 'Small Gods', author: 'Terry Pratchett' });

  const result = await applyManualImport({ path: file, bookId });
  assert.equal(result.bookId, bookId);
  assert.ok(fs.existsSync(result.path));
  assert.match(result.path, /Terry Pratchett\/Small Gods \(1992\)\.epub$/);
  assert.equal(fs.existsSync(file), false, 'the source is moved, not copied');
  assert.equal(get('SELECT quality FROM book_files WHERE book_id = ?', bookId).quality, 'manual');

  // A file outside the shelves and the downloads folder is still refused.
  await assert.rejects(
    () => applyManualImport({ path: path.join(os.tmpdir(), 'not-in-shelfarr.epub'), bookId }),
    /not inside a library folder/
  );
});
