import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-covercache-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { storeCover, readCachedCover, coverCacheDir } = await import('../server/covercache.js');

const jpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  Buffer.alloc(1200, 7),
]);

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
});

test('a flaky cover is retried and only the success is cached', async () => {
  let calls = 0;
  const url = 'https://covers.example/slow.jpg';
  const fetchImpl = async (_url, options) => {
    assert.equal(options.redirect, 'follow');
    calls += 1;
    if (calls < 3) throw new Error('upstream timed out');
    return response(jpeg);
  };
  const first = await storeCover(url, { fetchImpl, delays: [0, 0, 0], negativeMs: 0 });
  assert.equal(calls, 3);
  assert.equal(first.type, 'image/jpeg');
  const again = await storeCover(url, { fetchImpl, delays: [0, 0, 0], negativeMs: 0 });
  assert.equal(calls, 3);
  assert.equal(again.bytes.length, first.bytes.length);
  assert.ok(readCachedCover(url));
  assert.equal(fs.readdirSync(coverCacheDir()).some((name) => name.endsWith('.tmp')), false);
});

test('a failed cover is not written and can be tried again', async () => {
  let calls = 0;
  const url = 'https://covers.example/missing.jpg';
  const fetchImpl = async () => {
    calls += 1;
    return response(Buffer.from('nope'), 503);
  };
  await assert.rejects(() => storeCover(url, { fetchImpl, delays: [0, 0, 0], negativeMs: 0 }));
  assert.equal(calls, 3);
  assert.equal(readCachedCover(url), null);
  await assert.rejects(() => storeCover(url, { fetchImpl, delays: [0, 0, 0], negativeMs: 0 }));
  assert.equal(calls, 6);
});
