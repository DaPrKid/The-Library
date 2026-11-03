import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-readarr-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { readarr } = await import('../server/readarr.js');
const { run, get, now } = db;

let server;
let base;
let token;
let authorId;
let bookId;

before(async () => {
  token = db.createApiToken({ name: 'Prowlarr', scope: 'read' });

  authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'OL-A', 'Terry Pratchett', 'Pratchett, Terry', 'English humourist.', '', 1, '', now()
  ).lastInsertRowid);

  bookId = Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
       monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    authorId, 'OL-W', 'The Long Earth', 'long earth', '2012-06-19', 'Stepping across worlds.',
    'https://covers.test/long-earth.jpg', 1, 'available', '2012-07-01T10:00:00Z'
  ).lastInsertRowid);

  run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, path.join(dir, 'books', 'The Long Earth.epub'), 2048, 'epub', 'epub', now()
  );
  run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, path.join(dir, 'books', 'The Long Earth.mobi'), 1024, 'mobi', 'mobi', now()
  );

  const app = express();
  app.use('/api/v1', readarr);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

const call = async (pathname, { key = token, method = 'GET' } = {}) => {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: key ? { 'x-api-key': key } : {},
  });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
};

test('system/status answers as Readarr so *arr clients accept it', async () => {
  const { status, body } = await call('/api/v1/system/status');
  assert.equal(status, 200);
  assert.equal(body.appName, 'Readarr');
  assert.equal(body.instanceName, 'Shelfarr');
  assert.match(body.version, /^\d+\.\d+\.\d+/);
  assert.equal(typeof body.startTime, 'string');
  assert.equal(body.isDocker, fs.existsSync('/.dockerenv'));
  assert.ok(body.bookCount >= 1);
  assert.ok(body.authorCount >= 1);
});

test('a key is required, and can arrive as a header or a query parameter', async () => {
  assert.equal((await call('/api/v1/system/status', { key: null })).status, 401);
  assert.equal((await call('/api/v1/system/status', { key: 'shr_wrong' })).status, 401);

  const res = await fetch(`${base}/api/v1/rootfolder?apikey=${encodeURIComponent(token)}`);
  assert.equal(res.status, 200);
});

test('root folders report their path, accessibility and free space', async () => {
  const { status, body } = await call('/api/v1/rootfolder');
  assert.equal(status, 200);
  assert.ok(Array.isArray(body) && body.length >= 1);

  const root = body[0];
  assert.equal(root.path, db.getSettings().rootFolder);
  assert.equal(root.accessible, true);
  assert.equal(typeof root.freeSpace, 'number');
});

test('quality and metadata profiles use Readarr resource shapes', async () => {
  const quality = (await call('/api/v1/qualityprofile')).body;
  assert.ok(quality.length >= 1);
  const profile = quality[0];
  assert.equal(typeof profile.id, 'number');
  assert.equal(typeof profile.name, 'string');
  assert.equal(typeof profile.cutoff, 'number');
  assert.ok(profile.items.some((item) => item.quality.name === 'EPUB' && item.allowed));
  assert.equal(profile.items[0].quality.source, 'shelfarr');

  const metadata = (await call('/api/v1/metadataprofile')).body;
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].id, 1);
  assert.equal(metadata[0].allowedLanguages, 'English');
});

test('an author carries their shelf statistics and their books', async () => {
  const list = (await call('/api/v1/author')).body;
  const author = list.find((row) => row.id === authorId);
  assert.equal(author.authorName, 'Terry Pratchett');
  assert.equal(author.foreignAuthorId, 'OL-A');
  assert.equal(author.monitored, true);
  assert.equal(author.statistics.bookCount, 1);
  assert.equal(author.statistics.availableBookCount, 1);
  assert.equal(author.statistics.percentOfBooks, 100);

  const detail = (await call(`/api/v1/author/${authorId}`)).body;
  assert.equal(detail.books.length, 1);
  assert.equal(detail.books[0].title, 'The Long Earth');
  assert.equal(detail.books[0].author.id, authorId);
});

test('a book carries its author, cover, file and statistics', async () => {
  const detail = (await call(`/api/v1/book/${bookId}`)).body;
  assert.equal(detail.title, 'The Long Earth');
  assert.equal(detail.foreignBookId, 'OL-W');
  assert.equal(detail.authorTitle, 'Terry Pratchett');
  assert.equal(detail.releaseDate, '2012-06-19T00:00:00Z');
  assert.equal(detail.images[0].coverType, 'cover');
  assert.equal(detail.bookFiles.length, 2);
  assert.equal(detail.bookFiles[0].quality.name, 'EPUB');
  assert.equal(detail.bookFiles[0].size, 2048);
  assert.equal(detail.bookFiles[1].quality.name, 'MOBI');
  assert.equal(detail.statistics.bookFileCount, 2);
  assert.equal(detail.statistics.sizeOnDisk, 3072);

  const byAuthor = (await call(`/api/v1/book?authorId=${authorId}`)).body;
  assert.equal(byAuthor.length, 1);
});

test('lists page the way Readarr pages them', async () => {
  const res = await fetch(`${base}/api/v1/book?page=1&pageSize=1`, { headers: { 'x-api-key': token } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).length, 1);
  assert.equal(res.headers.get('x-total-count'), '1');
});

test('a lookup without a term is an empty list, and writes are refused', async () => {
  const lookup = await call('/api/v1/book/lookup?term=');
  assert.equal(lookup.status, 200);
  assert.deepEqual(lookup.body, []);

  const write = await call('/api/v1/book', { method: 'POST' });
  assert.equal(write.status, 501);
  assert.match(write.body.message, /read-only/i);

  const unknown = await call('/api/v1/queue');
  assert.equal(unknown.status, 404);
});

test('a book that does not exist is a 404 with a message', async () => {
  const { status, body } = await call('/api/v1/book/99999');
  assert.equal(status, 404);
  assert.match(body.message, /not found/i);

  assert.equal((await call(`/api/v1/book/${bookId}`, { key: null })).status, 401);
  assert.ok(get('SELECT id FROM books WHERE id = ?', bookId));
});

test('the container API_KEY answers without any stored token', async () => {
  process.env.API_KEY = 'env-integration-key';
  try {
    const status = await fetch(`${base}/api/v1/system/status`, {
      headers: { 'x-api-key': 'env-integration-key' },
    });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).appName, 'Readarr');

    assert.equal((await fetch(`${base}/api/v1/author?apikey=env-integration-key`)).status, 200);

    const wrong = await fetch(`${base}/api/v1/system/status`, {
      headers: { 'x-api-key': 'env-integration-key-2' },
    });
    assert.equal(wrong.status, 401);
  } finally {
    delete process.env.API_KEY;
  }
});

test('the General settings key authenticates the Readarr shim', async () => {
  const res = await fetch(`${base}/api/v1/system/status`, { headers: { 'x-api-key': db.appApiKey() } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).appName, 'Readarr');
});
