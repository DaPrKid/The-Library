import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-notify-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const {
  createTarget, updateTarget, listTargets, dispatch, testTargets, notificationTypes, targetWants,
} = await import('../server/notifications.js');

const calls = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    calls.push({ url: req.url, headers: req.headers, body, method: req.method });
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

test('every provider is described well enough to build a form', () => {
  for (const type of ['gotify', 'ntfy', 'discord', 'telegram', 'slack', 'pushover', 'webhook']) {
    assert.ok(notificationTypes[type], `${type} exists`);
    assert.ok(notificationTypes[type].label);
    assert.ok(Array.isArray(notificationTypes[type].fields));
  }
});

test('targets carry their own event filter', () => {
  const all = { enabled: 1, events: '*' };
  const onlyFailures = { enabled: 1, events: 'downloadFailed,indexerDown' };
  assert.equal(targetWants(all, 'imported'), true);
  assert.equal(targetWants(onlyFailures, 'imported'), false);
  assert.equal(targetWants(onlyFailures, 'downloadFailed'), true);
  assert.equal(targetWants({ ...all, enabled: 0 }, 'imported'), false);
});

test('a notification reaches every channel that wants the event', async () => {
  createTarget({ name: 'Phone (Gotify)', type: 'gotify', url: base, token: 'app-token' });
  createTarget({ name: 'ntfy', type: 'ntfy', url: base, token: 'alerts' });
  createTarget({ name: 'Discord', type: 'discord', url: `${base}/discord` });
  createTarget({ name: 'Failures only', type: 'webhook', url: `${base}/failures`, events: 'downloadFailed' });

  calls.length = 0;
  const results = await dispatch('imported', { title: 'The Long Earth', message: 'Imported EPUB' });
  assert.equal(results.length, 3, 'the failures-only webhook is not sent to');
  assert.ok(results.every((row) => row.ok));

  const gotify = calls.find((call) => call.url.startsWith('/message?token=app-token'));
  assert.ok(gotify, 'Gotify is posted to with the app token');
  assert.match(gotify.body, /The Long Earth/);

  const ntfy = calls.find((call) => call.url === '/alerts');
  assert.ok(ntfy, 'ntfy uses the topic as its path');
  assert.equal(ntfy.headers['x-title'], 'The Long Earth');

  const discord = calls.find((call) => call.url === '/discord');
  assert.match(discord.body, /Imported EPUB/);

  calls.length = 0;
  await dispatch('downloadFailed', { title: 'Guards! Guards!', message: 'No book file' });
  assert.ok(calls.some((call) => call.url === '/failures'), 'the failures-only webhook hears about failures');
  assert.equal(calls.length, 4);

  // A stored token is never replaced by the mask the UI sends back.
  const target = listTargets().find((row) => row.name === 'Phone (Gotify)');
  const updated = updateTarget(target.id, { name: 'Phone', token: '********' });
  assert.equal(updated.token, 'app-token');
  assert.equal(updated.name, 'Phone');
});

test('the test button reports per-channel results', async () => {
  const result = await testTargets();
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 4);
  assert.ok(result.results.every((row) => row.ok));
});

test.after(async () => { await new Promise((resolve) => server.close(resolve)); });
