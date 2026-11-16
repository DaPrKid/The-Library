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
let fullToken;
let authorId;
let bookId;

before(async () => {
  token = db.createApiToken({ name: 'Prowlarr', scope: 'read' });
  fullToken = db.createApiToken({ name: 'Prowlarr sync', scope: 'full' });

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

const call = async (pathname, { key = token, method = 'GET', body } = {}) => {
  const headers = key ? { 'x-api-key': key } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const type = res.headers.get('content-type') || '';
  const payload = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body: payload, headers: res.headers };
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

test('tags are an empty list because Shelfarr does not assign them', async () => {
  const tags = await call('/api/v1/tag');
  assert.equal(tags.status, 200);
  assert.deepEqual(tags.body, []);
  const detail = await call('/api/v1/tag/detail');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body, []);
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

  const write = await call('/api/v1/book', { key: fullToken, method: 'POST' });
  assert.equal(write.status, 501);
  assert.match(write.body.message, /read-only|not implemented/i);

  // A read-only token must not reach any write, whatever the route.
  assert.equal((await call('/api/v1/book', { method: 'POST' })).status, 403);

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

test('the indexer schema offers Newznab and Torznab, which Prowlarr requires', async () => {
  const { status, body } = await call('/api/v1/indexer/schema');
  assert.equal(status, 200);
  assert.deepEqual(body.map((row) => row.implementation).sort(), ['Newznab', 'Torznab']);

  for (const schema of body) {
    assert.equal(schema.configContract, `${schema.implementation}Settings`);
    assert.equal(schema.name, schema.implementation);

    const names = schema.fields.map((field) => field.name);
    for (const name of [
      'baseUrl', 'apiPath', 'apiKey', 'categories', 'minimumSeeders',
      'seedCriteria.seedRatio', 'seedCriteria.seedTime',
      'rejectBlocklistedTorrentHashesWhileGrabbing',
    ]) {
      assert.ok(names.includes(name), `${schema.implementation} is missing ${name}`);
    }

    // Prowlarr splices its values into these, so they have to be typed.
    assert.equal(schema.fields.find((field) => field.name === 'categories').type, 'indexerCategories');
    assert.ok(Array.isArray(schema.fields.find((field) => field.name === 'categories').value));
  }
});

test('Prowlarr can test, add, update and remove a synced indexer', async () => {
  const probe = await call('/api/v1/indexer/test', {
    key: fullToken, method: 'POST', body: { name: 'Test (Prowlarr)', implementation: 'Newznab' },
  });
  assert.equal(probe.status, 200);
  assert.deepEqual((await call('/api/v1/indexer')).body, []);

  const indexer = {
    id: 0,
    name: 'MyTracker (Prowlarr)',
    implementation: 'Torznab',
    configContract: 'TorznabSettings',
    fields: [
      { name: 'baseUrl', value: 'http://192.168.5.2:9696/5/' },
      { name: 'apiPath', value: '/api' },
      { name: 'apiKey', value: 'prowlarr-key' },
      { name: 'categories', value: [7000, 7020] },
    ],
  };

  assert.equal((await call('/api/v1/indexer', { method: 'POST', body: indexer })).status, 403);

  const created = await call('/api/v1/indexer', { key: fullToken, method: 'POST', body: indexer });
  assert.equal(created.status, 201);
  assert.equal(typeof created.body.id, 'number');
  assert.equal(created.body.name, 'MyTracker (Prowlarr)');
  const mirrored = get('SELECT type, url, api_key, categories FROM indexers WHERE prowlarr_id = ?', created.body.id);
  assert.equal(mirrored.type, 'torznab');
  assert.equal(mirrored.url, 'http://192.168.5.2:9696/5/');
  assert.equal(mirrored.api_key, 'prowlarr-key');
  assert.match(mirrored.categories, /7000/);

  const list = (await call('/api/v1/indexer')).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, created.body.id);
  assert.equal(list[0].fields[3].value[1], 7020);

  const updated = await call(`/api/v1/indexer/${created.body.id}`, {
    key: fullToken, method: 'PUT', body: { ...indexer, name: 'Renamed (Prowlarr)' },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.name, 'Renamed (Prowlarr)');
  assert.equal(updated.body.id, created.body.id);

  assert.equal((await call(`/api/v1/indexer/${created.body.id}`)).status, 200);
  // Deleting the collection is not a thing; only a single indexer can go.
  assert.equal((await call('/api/v1/indexer', { key: fullToken, method: 'DELETE' })).status, 501);

  assert.equal((await call(`/api/v1/indexer/${created.body.id}`, { key: fullToken, method: 'DELETE' })).status, 200);
  assert.equal(get('SELECT id FROM indexers WHERE prowlarr_id = ?', created.body.id), undefined);
  assert.deepEqual((await call('/api/v1/indexer')).body, []);
  assert.equal((await call(`/api/v1/indexer/${created.body.id}`)).status, 404);
});

test('the General settings key authenticates the Readarr shim', async () => {
  const res = await fetch(`${base}/api/v1/system/status`, { headers: { 'x-api-key': db.appApiKey() } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).appName, 'Readarr');
});
