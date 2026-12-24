import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-api-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { api } = await import('../server/api.js');
const { apiGuard } = await import('../server/auth.js');
const { opds } = await import('../server/opds.js');
const { run, get, now } = db;

let server;
let base;
let bookId;
let adminId;

before(async () => {
  adminId = db.createUser({ email: 'admin@test', username: 'admin', password: 'secret1', role: 'admin' }).id;
  const app = express();
  // The real guard needs a session; these tests act as the administrator.
  app.use((req, _res, next) => { req.user = { id: adminId, email: 'admin@test', username: 'admin', role: 'admin' }; next(); });
  app.use('/api', api);
  app.use('/opds', opds);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'OL-A', 'Terry Pratchett', 'Pratchett, Terry', '', '', 1, '', now()
  ).lastInsertRowid);
  bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    authorId, 'OL-W', 'Original Title', 'original title', '2012-06-19', '', '', 1, 'wanted', now()
  ).lastInsertRowid);
});

after(() => {
  // fetch keeps sockets alive; close them or the runner waits for the pool.
  server?.closeAllConnections?.();
  server?.close();
});

const call = async (p, options = {}) => {
  const res = await fetch(`${base}${p}`, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const type = res.headers.get('content-type') || '';
  const body = type.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
};

test('a book can be corrected by hand, and the edit sticks', async () => {
  const { status, body } = await call(`/api/books/${bookId}`, {
    method: 'PUT',
    body: JSON.stringify({
      title: 'The Long Earth', series: 'The Long Earth', series_index: '1',
      publisher: 'Doubleday', page_count: 336, isbn: '9780062068682',
      language: 'en', overview: 'Stepping across worlds.', metadata_locked: true,
    }),
  });
  assert.equal(status, 200);
  assert.equal(body.title, 'The Long Earth');
  assert.equal(body.publisher, 'Doubleday');
  assert.equal(body.page_count, 336);
  assert.equal(body.isbn, '9780062068682');
  assert.equal(body.series, 'The Long Earth');

  const fetched = await call(`/api/books/${bookId}`);
  assert.equal(fetched.body.title, 'The Long Earth');
  assert.equal(fetched.body.metadata_locked, 1);
});

test('an empty title is refused', async () => {
  const { status } = await call(`/api/books/${bookId}`, { method: 'PUT', body: JSON.stringify({ title: '  ' }) });
  assert.equal(status, 400);
});

test('the metadata editor saves tags, sort title and a new author', async () => {
  const updated = await call(`/api/books/${bookId}`, {
    method: 'PUT',
    body: JSON.stringify({ tags: ['fantasy', 'Magic', 'fantasy'], sort_title: 'long earth, the', metadata_locked: true }),
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.tags, ['fantasy', 'Magic']);
  assert.equal(updated.body.sort_title, 'long earth, the');

  const authorId = get('SELECT author_id FROM books WHERE id = ?', bookId).author_id;
  const tempBookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, added_at) VALUES(?,?,?,?,?)',
    authorId, 'OL-TEMP-AUTHOR', 'Temp Author Book', 'temp author book', now()
  ).lastInsertRowid);
  const moved = await call(`/api/books/${tempBookId}`, {
    method: 'PUT', body: JSON.stringify({ author_name: 'Ursula K. Le Guin' }),
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.author_name, 'Ursula K. Le Guin');
  assert.ok(moved.body.author_id !== authorId, 'a new author row is made');
  run('DELETE FROM books WHERE id = ?', tempBookId);
  run('DELETE FROM authors WHERE name = ?', 'Ursula K. Le Guin');

  const search = await call(`/api/books/${bookId}/metadata-search`);
  assert.equal(search.status, 200);
  assert.ok(Array.isArray(search.body.sources));
  assert.ok(search.body.sources.some((source) => source.id === 'openlibrary' && source.enabled));
  assert.deepEqual(search.body.results, []);

  const byGoodreads = await call(`/api/books/${bookId}/metadata-search?identifier=6383507&source=google`);
  assert.equal(byGoodreads.status, 200);
  assert.equal(byGoodreads.body.query, 'goodreads:6383507');
  assert.equal(byGoodreads.body.identifier?.type, 'goodreads');
  assert.deepEqual(byGoodreads.body.results, []);
});

test('settings hide the SMTP password and no longer offer grabDelay', async () => {
  const { body } = await call('/api/settings');
  assert.equal(Object.hasOwn(body, 'grabDelay'), false);
  assert.equal(body.smtpPass, '');
  await call('/api/settings', { method: 'PUT', body: JSON.stringify({ smtpPass: 'hunter2', cutoffFormat: 'epub' }) });
  const after = await call('/api/settings');
  assert.equal(after.body.smtpPass, '********');
  // Saving the masked value back must not destroy the real one.
  await call('/api/settings', { method: 'PUT', body: JSON.stringify({ smtpPass: '********' }) });
  assert.equal(db.getSettings().smtpPass, 'hunter2');
});

test('the Hardcover token is stored, masked, and a masked save keeps it', async () => {
  const saved = await call('/api/settings', {
    method: 'PUT', body: JSON.stringify({ hardcoverApiKey: 'test-hc-key' }),
  });
  assert.equal(saved.body.hardcoverApiKey, '********');
  assert.equal(db.getSettings().hardcoverApiKey, 'test-hc-key');
  await call('/api/settings', { method: 'PUT', body: JSON.stringify({ hardcoverApiKey: '********' }) });
  assert.equal(db.getSettings().hardcoverApiKey, 'test-hc-key');
});

test('removing a queue item with blocklist=true really blocks the release', async () => {
  run(
    `INSERT INTO queue(book_id, book_title, author_name, title, indexer_id, client_id, size, download_url, guid, format, progress, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    bookId, 'The Long Earth', 'Terry Pratchett', 'Bad.epub', 0, null, 0, 'http://example.test/bad', 'block-me', 'epub', 0, 'failed', now(), now()
  );
  const queueId = get("SELECT id FROM queue WHERE guid = 'block-me'").id;

  const removed = await call(`/api/queue/${queueId}?blocklist=true`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  const blocked = await call('/api/blocklist');
  assert.equal(blocked.body.length, 1);
  assert.equal(blocked.body[0].guid, 'block-me');

  const grab = await call('/api/releases/grab', {
    method: 'POST',
    body: JSON.stringify({ bookId, release: { downloadUrl: 'http://example.test/bad', guid: 'block-me', title: 'Bad.epub', format: 'epub' } }),
  });
  assert.equal(grab.status, 409);
  assert.match(grab.body.error, /blocklist/);

  const unblocked = await call(`/api/blocklist/${blocked.body[0].id}`, { method: 'DELETE' });
  assert.equal(unblocked.status, 200);
  assert.equal((await call('/api/blocklist')).body.length, 0);
});

test('scanning adopts files and organising renames them', async () => {
  const file = path.join(db.getSettings().rootFolder, 'Terry Pratchett', 'The Long Earth (2012).epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fake epub');

  const scan = await call('/api/library/scan', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.adopted, 1);

  // Rename the book, then ask the library to put the file where the template says.
  await call(`/api/books/${bookId}`, { method: 'PUT', body: JSON.stringify({ title: 'The Long Earth (Revised)' }) });
  const organised = await call(`/api/books/${bookId}/organize`, { method: 'POST' });
  assert.equal(organised.status, 200);
  assert.equal(organised.body.moved, true);
  assert.match(organised.body.to, /The Long Earth \(Revised\) \(2012\)\.epub$/);
  assert.ok(fs.existsSync(organised.body.to));

  const all = await call('/api/library/organize', { method: 'POST' });
  assert.equal(all.status, 200);
  assert.equal(all.body.failed.length, 0);
});

test('the backfill reports its state', async () => {
  const started = await call('/api/library/backfill', { method: 'POST' });
  assert.equal(started.status, 200);
  assert.equal(typeof started.body.running, 'boolean');
  const state = await call('/api/library/backfill');
  assert.ok(state.body.total >= 1);
});

test('OPDS is closed without a token and serves an acquisition feed with one', async () => {
  const closed = await fetch(`${base}/opds`);
  assert.equal(closed.status, 401);

  const { body } = await call('/api/system/opds-token', { method: 'POST', body: JSON.stringify({}) });
  assert.ok(body.token.length > 10);

  const feed = await fetch(`${base}/opds?token=${body.token}`);
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('content-type'), /atom\+xml/);
  const xml = await feed.text();
  assert.match(xml, /<feed /);
  assert.match(xml, /\/opds\/recent/);

  const recent = await fetch(`${base}/opds/recent?token=${body.token}`);
  const recentXml = await recent.text();
  assert.match(recentXml, /http:\/\/opds-spec\.org\/acquisition\/open-access/);
  assert.match(recentXml, /application\/epub\+zip/);

  const download = await fetch(`${base}/opds/books/${bookId}/download?token=${body.token}`);
  assert.equal(download.status, 200);

  const bad = await fetch(`${base}/opds?token=wrong`);
  assert.equal(bad.status, 401);
});

test('the status endpoint reports the shelf, the queue and the database', async () => {
  const { status, body } = await call('/api/system/status');
  assert.equal(status, 200);
  assert.equal(body.library.files >= 1, true);
  assert.ok(body.database.size > 0);
  assert.equal(typeof body.opds.enabled, 'boolean');
  assert.equal(body.cutoffFormat, 'epub');
});

test('the backup endpoint returns a SQLite file', async () => {
  const res = await fetch(`${base}/api/system/backup`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition') || '', /shelfarr-backup-.*\.db/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0, 15).toString(), 'SQLite format 3');
});

test('duplicates, series gaps, backups and notification switches are exposed', async () => {
  const duplicates = await call('/api/library/duplicates');
  assert.equal(duplicates.status, 200);
  assert.ok(Array.isArray(duplicates.body));

  const series = await call('/api/library/series');
  assert.equal(series.status, 200);
  assert.ok(Array.isArray(series.body));

  const backup = await call('/api/system/backups/run', { method: 'POST' });
  assert.equal(backup.status, 200);
  assert.ok(backup.body.file, 'no backup file was written');

  const report = await call('/api/system/backups');
  assert.equal(report.status, 200);
  assert.equal(report.body.files.length >= 1, true);

  const cancel = await call('/api/library/backfill/cancel', { method: 'POST' });
  assert.equal(cancel.status, 200);
  assert.equal(typeof cancel.body.running, 'boolean');

  // Nothing is configured in the test environment, so a test notification has
  // nowhere to go — the endpoint must say so instead of pretending it sent one.
  const test = await call('/api/system/notify-test', { method: 'POST' });
  assert.equal(test.status, 200);
  assert.equal(test.body.ok, false);
});

test('notification switches round-trip through settings', async () => {
  await call('/api/settings', { method: 'PUT', body: JSON.stringify({ notifyOnImport: 'false' }) });
  assert.equal((await call('/api/settings')).body.notifyOnImport, 'false');
  await call('/api/settings', { method: 'PUT', body: JSON.stringify({ notifyOnImport: 'true' }) });
  assert.equal((await call('/api/settings')).body.notifyOnImport, 'true');
});

test('API tokens are scoped, revocable and work without a session', async () => {
  const read = await call('/api/system/tokens', {
    method: 'POST', body: JSON.stringify({ name: 'Reader', scope: 'read' }),
  });
  assert.equal(read.status, 201);
  assert.match(read.body.token, /^shr_/);

  const full = await call('/api/system/tokens', {
    method: 'POST', body: JSON.stringify({ name: 'Writer', scope: 'full' }),
  });
  assert.equal(full.status, 201);

  assert.equal((await call('/api/system/tokens', { method: 'POST', body: JSON.stringify({ name: '' }) })).status, 400);

  // A second app with the real guard, so the token path is actually exercised.
  const guarded = express();
  guarded.use('/api', apiGuard, api);
  const tokenServer = guarded.listen(0, '127.0.0.1');
  await new Promise((resolve) => tokenServer.once('listening', resolve));
  const tokenBase = `http://127.0.0.1:${tokenServer.address().port}`;
  const auth = (token) => ({ authorization: `Bearer ${token}` });

  try {
    assert.equal((await fetch(`${tokenBase}/api/system/status`)).status, 401);

    const reading = await fetch(`${tokenBase}/api/system/status`, { headers: auth(read.body.token) });
    assert.equal(reading.status, 200);
    assert.equal((await reading.json()).version.startsWith('1.'), true);

    // A read-only token must not be able to change anything.
    const writing = await fetch(`${tokenBase}/api/system/prune`, { method: 'POST', headers: auth(read.body.token) });
    assert.equal(writing.status, 403);

    const admin = await fetch(`${tokenBase}/api/system/prune`, { method: 'POST', headers: auth(full.body.token) });
    assert.equal(admin.status, 200);

    const bogus = await fetch(`${tokenBase}/api/system/status`, { headers: auth('shr_not-a-real-token') });
    assert.equal(bogus.status, 401);
  } finally {
    tokenServer.closeAllConnections?.();
    tokenServer.close();
  }

  const listed = await call('/api/system/tokens');
  assert.equal(listed.body.length, 2);
  assert.equal(Object.hasOwn(listed.body[0], 'token_hash'), false, 'hashes must never leave the server');
  assert.equal(listed.body.find((token) => token.name === 'Reader').token, read.body.token,
    'the key can be shown again later');

  const reader = listed.body.find((token) => token.name === 'Reader');
  assert.equal((await call(`/api/system/tokens/${reader.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/system/tokens')).body.length, 1);
});

test('a search-and-request token may look and ask, and nothing more', async () => {
  const created = await call('/api/system/tokens', {
    method: 'POST', body: JSON.stringify({ name: 'Discovarr', scope: 'search:read,requests:write' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.scope, 'search:read,requests:write');

  // A scope this build does not know is refused instead of silently widened.
  const badScope = await call('/api/system/tokens', {
    method: 'POST', body: JSON.stringify({ name: 'Bad', scope: 'everything' }),
  });
  assert.equal(badScope.status, 400);

  const guarded = express();
  guarded.use('/api', apiGuard, api);
  const srv = guarded.listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const auth = { authorization: `Bearer ${created.body.token}` };
  const posting = (p, body) => fetch(`${url}${p}`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  try {
    assert.equal((await fetch(`${url}/api/books`, { headers: auth })).status, 200, 'search reads the catalogue');

    const monitor = await posting('/api/books/monitor', { ids: [bookId], monitored: true });
    assert.equal(monitor.status, 200, 'a request may monitor a book');

    const prune = await fetch(`${url}/api/system/prune`, { method: 'POST', headers: auth });
    assert.equal(prune.status, 403);
    assert.match((await prune.json()).error, /search and request/i);

    assert.equal((await posting('/api/books/remove', { ids: [bookId] })).status, 403, 'removing is not a request');
    assert.equal((await fetch(`${url}/api/books`)).status, 401, 'a token is still required');

    // The scope changes in place, so an app keeps the secret it already has.
    const listed = (await call('/api/system/tokens')).body.find((row) => row.name === 'Discovarr');
    const narrowed = await call(`/api/system/tokens/${listed.id}`, {
      method: 'PUT', body: JSON.stringify({ scope: 'read' }),
    });
    assert.equal(narrowed.status, 200);
    assert.equal(narrowed.body.scope, 'read');
    assert.equal((await posting('/api/books/monitor', { ids: [bookId] })).status, 403,
      'the same token is read-only now');

    assert.equal((await call(`/api/system/tokens/${listed.id}`, { method: 'DELETE' })).status, 200);
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('users can be listed, added and removed, with the last admin protected', async () => {
  const created = await call('/api/users', {
    method: 'POST',
    body: JSON.stringify({ email: 'reader@test', username: 'reader', password: 'secret1', role: 'user' }),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.role, 'user');

  const list = await call('/api/users');
  assert.equal(list.body.length, 2, 'the admin plus the new reader');

  const duplicate = await call('/api/users', {
    method: 'POST',
    body: JSON.stringify({ email: 'reader@test', username: 'reader', password: 'secret1' }),
  });
  assert.equal(duplicate.status, 409);

  const removed = await call(`/api/users/${created.body.id}`, { method: 'DELETE' });
  assert.equal(removed.status, 200);

  // The signed-in account is the only admin and cannot be removed.
  const selfDelete = await call(`/api/users/${adminId}`, { method: 'DELETE' });
  assert.equal(selfDelete.status, 400);
});

test('API_KEY from the environment is an administrator credential', async () => {
  process.env.API_KEY = 'env-admin-key';
  const app = express();
  app.use('/api', apiGuard, api);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const url = `http://127.0.0.1:${srv.address().port}`;

  try {
    const read = await fetch(`${url}/api/system/status`, { headers: { 'x-api-key': 'env-admin-key' } });
    assert.equal(read.status, 200);

    // Read/write, so an administrator-only route lets it through instead of 403.
    const write = await fetch(`${url}/api/system/tokens`, {
      method: 'POST',
      headers: { 'x-api-key': 'env-admin-key', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Integration', scope: 'read' }),
    });
    assert.ok(write.status < 300, `expected the key to write, got ${write.status}`);

    const wrong = await fetch(`${url}/api/system/status`, { headers: { 'x-api-key': 'not-the-key' } });
    assert.equal(wrong.status, 401);
  } finally {
    delete process.env.API_KEY;
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('the container API_KEY also opens the OPDS catalogue', async () => {
  process.env.API_KEY = 'env-opds-key';
  try {
    assert.equal((await fetch(`${base}/opds?token=env-opds-key`)).status, 200);
    assert.equal((await fetch(`${base}/opds?token=not-the-key`)).status, 401);
  } finally {
    delete process.env.API_KEY;
  }
});

test('the General settings key is readable, usable and rotatable', async () => {
  const first = (await call('/api/system/api-key')).body.key;
  assert.match(first, /^shr_app_/);
  assert.equal((await call('/api/system/api-key')).body.key, first, 'the key is stable between reads');

  const app = express();
  app.use('/api', apiGuard, api);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => srv.once('listening', resolve));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const using = (key) => fetch(`${url}/api/system/status`, { headers: { 'x-api-key': key } });

  try {
    assert.equal((await using(first)).status, 200);

    const rotated = await fetch(`${url}/api/system/api-key`, { method: 'POST', headers: { 'x-api-key': first } });
    const next = (await rotated.json()).key;
    assert.match(next, /^shr_app_/);
    assert.notEqual(next, first);

    assert.equal((await using(first)).status, 401, 'the old key stops working');
    assert.equal((await using(next)).status, 200, 'the new key works');
  } finally {
    srv.closeAllConnections?.();
    srv.close();
  }
});

test('the review queue, manual import and refresh-all endpoints answer', async () => {
  const queue = await call('/api/review-queue');
  assert.equal(queue.status, 200);
  assert.equal(queue.body.count, queue.body.files.length);

  const scanned = await call('/api/review-queue/scan', { method: 'POST' });
  assert.equal(scanned.status, 200);
  assert.equal(typeof scanned.body.added, 'number');

  const listing = await call('/api/manual-import');
  assert.equal(listing.status, 200);
  assert.equal(listing.body.truncated, false);
  assert.equal(listing.body.lookupLimited, false);
  assert.ok(Array.isArray(listing.body.books));

  const empty = await call('/api/manual-import/bulk', {
    method: 'POST', body: JSON.stringify({ items: [] }),
  });
  assert.equal(empty.status, 400);

  const refresh = await call('/api/library/refresh-all');
  assert.equal(refresh.status, 200);
  assert.equal(refresh.body.running, false);
  assert.equal(refresh.body.total, 0);
});

test('a book with no cover answers 404 instead of redirecting nowhere', async () => {
  const res = await fetch(`${base}/api/books/${bookId}/cover`, { redirect: 'manual' });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.match(body.error, /cover/i);
});

test('a manual-import lookup without a term costs no request upstream', async () => {
  const empty = await call('/api/manual-import/lookup');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { matches: [], error: null });
});
