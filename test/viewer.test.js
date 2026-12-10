import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-viewer-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { api } = await import('../server/api.js');

let server;
let base;

before(async () => {
  db.createUser({ email: 'admin@test', username: 'admin', password: 'secret1', role: 'admin' });
  db.createUser({ email: 'viewer@test', username: 'viewer', password: 'secret1', role: 'user' });
  const app = express();
  // Stands in for the session guard; `x-test-role: admin` acts as the administrator.
  app.use((req, _res, next) => {
    const admin = req.headers['x-test-role'] === 'admin';
    req.user = {
      id: admin ? 1 : 2,
      email: admin ? 'admin@test' : 'viewer@test',
      username: admin ? 'admin' : 'viewer',
      role: admin ? 'admin' : 'user',
    };
    next();
  });
  app.use('/api', api);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

const call = async (method, pathname, body, role) => {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role === 'admin' ? { 'x-test-role': 'admin' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

test('a viewer reads the library but is refused every mutation', async () => {
  assert.equal((await call('GET', '/api/books')).status, 200);
  assert.equal((await call('GET', '/api/authors')).status, 200);

  const create = await call('POST', '/api/books', { foreignId: 'OL-X', title: 'Nope', authorName: 'Nobody' });
  assert.equal(create.status, 403);
  assert.match(create.body.error, /administrator/i);

  // The ones that were previously open: monitor, grab, queue, import, organise.
  assert.equal((await call('POST', '/api/books/monitor', { ids: [1], monitored: false })).status, 403);
  assert.equal((await call('POST', '/api/releases/grab', { bookId: 1, release: { guid: 'x' } })).status, 403);
  assert.equal((await call('DELETE', '/api/queue/1')).status, 403);
  assert.equal((await call('POST', '/api/manual-import', { path: '/tmp/x', bookId: 1 })).status, 403);
  assert.equal((await call('POST', '/api/books/1/organize')).status, 403);
  assert.equal((await call('PUT', '/api/settings', { rootFolder: '/tmp' })).status, 403);
  assert.equal((await call('POST', '/api/import-lists/apply', { csv: 'Title\nA' })).status, 403);
});

test('an administrator can still make those changes', async () => {
  const monitor = await call('POST', '/api/books/monitor', { ids: [1], monitored: false }, 'admin');
  assert.equal(monitor.status, 200);
  assert.equal(monitor.body.monitored, false);
});

test('an administrator can change a role, and the last administrator is kept', async () => {
  const promote = await call('PUT', '/api/users/2', { role: 'admin' }, 'admin');
  assert.equal(promote.status, 200);
  assert.equal(promote.body.role, 'admin');

  const demote = await call('PUT', '/api/users/2', { role: 'user' }, 'admin');
  assert.equal(demote.status, 200);
  assert.equal(demote.body.role, 'user');

  // Demoting the only administrator would lock everyone out of settings.
  const last = await call('PUT', '/api/users/1', { role: 'user' }, 'admin');
  assert.equal(last.status, 400);
  assert.match(last.body.error, /administrator/i);

  // A viewer cannot promote themselves.
  assert.equal((await call('PUT', '/api/users/2', { role: 'admin' })).status, 403);
  assert.equal((await call('PUT', '/api/users/2', { role: 'owner' }, 'admin')).status, 400);
});

test('a viewer gets the read-only error from the import-list preview too', async () => {
  const preview = await call('POST', '/api/import-lists/preview', { csv: 'Title\nA\n' });
  assert.equal(preview.status, 403);
});
