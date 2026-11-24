import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-prowlarr-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { syncProwlarr, prowlarrStatus } = await import('../server/prowlarr.js');
const { searchIndexer, testIndexer } = await import('../server/indexers.js');
const { all, get, setSettings } = await import('../server/db.js');

let indexers = [
  {
    id: 1,
    name: 'Books NZB',
    enable: true,
    protocol: 'usenet',
    capabilities: { categories: [{ id: 7000, name: 'Books', subCategories: [{ id: 7020, name: 'Books/Ebook' }] }] },
  },
  {
    id: 2,
    name: 'Books Torrents',
    enable: true,
    protocol: 'torrent',
    capabilities: { categories: [{ id: 7000, name: 'Books' }] },
  },
];

const keysSeen = [];
const searches = [];

const server = http.createServer((req, res) => {
  keysSeen.push(req.headers['x-api-key']);
  const url = new URL(req.url, 'http://127.0.0.1');

  res.setHeader('content-type', 'application/json');

  if (url.pathname === '/api/v1/indexer') {
    res.end(JSON.stringify(indexers));
    return;
  }

  if (url.pathname === '/api/v1/search') {
    // Prowlarr takes one parameter per category, so the values are kept as a list.
    searches.push({ ...Object.fromEntries(url.searchParams), categories: url.searchParams.getAll('categories') });
    if (String(url.searchParams.get('query') || '').includes('broken')) {
      res.statusCode = 400;
      res.end(JSON.stringify({
        title: 'One or more validation errors occurred.',
        status: 400,
        errors: { Categories: ["The value '7000,7020' is not valid."] },
      }));
      return;
    }
    res.end(JSON.stringify([
      {
        guid: 'prowlarr-guid-1',
        title: 'The Long Earth (2012) - Terry Pratchett.epub',
        size: 2048,
        protocol: 'usenet',
        indexerId: Number(url.searchParams.get('indexerIds')),
        downloadUrl: `http://127.0.0.1:${server.address().port}/api/v1/indexer/1/download?link=abc&file=book.nzb`,
        categories: [{ id: 7020, name: 'Books/Ebook' }],
      },
    ]));
    return;
  }

  res.statusCode = 404;
  res.end('{}');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

setSettings({ prowlarrUrl: `${base}/`, prowlarrApiKey: 'test-key' });

test('syncing mirrors Prowlarr indexers into local rows without duplicating them', async () => {
  const first = await syncProwlarr();
  assert.deepEqual({ found: first.found, created: first.created, updated: first.updated }, { found: 2, created: 2, updated: 0 });

  const rows = all("SELECT * FROM indexers WHERE type = 'prowlarr' ORDER BY prowlarr_id ASC");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'Books NZB');
  assert.equal(rows[0].prowlarr_id, 1);
  assert.equal(rows[0].enabled, 1);
  // Only book categories are asked for, not everything the indexer carries.
  assert.match(rows[0].categories, /7020/);
  assert.ok(keysSeen.length > 0 && keysSeen.every((key) => key === 'test-key'), 'every call carries the API key');

  const second = await syncProwlarr();
  assert.equal(second.created, 0);
  assert.equal(second.updated, 2);
  assert.equal(all("SELECT id FROM indexers WHERE type = 'prowlarr'").length, 2);
});

test('a search is proxied through Prowlarr and its link is usable by a download client', async () => {
  const row = get("SELECT * FROM indexers WHERE type = 'prowlarr' AND prowlarr_id = 1");

  const releases = await searchIndexer(row, 'The Long Earth');
  assert.equal(releases.length, 1);

  const [release] = releases;
  assert.equal(release.protocol, 'usenet');
  assert.equal(release.format, 'epub');
  assert.equal(release.indexerId, row.id);
  assert.equal(release.indexerName, 'Books NZB');
  // The client fetching this has no way to send X-Api-Key, so it must be in the URL.
  assert.match(release.downloadUrl, /[?&]apikey=test-key/);

  assert.equal(searches.length, 1);
  assert.equal(searches[0].indexerIds, '1');
  assert.equal(searches[0].type, 'search');
  // One parameter per category: a comma-separated list is a 400 from Prowlarr.
  assert.ok(searches[0].categories.length >= 2);
  assert.ok(searches[0].categories.includes('7000'));
  assert.ok(searches[0].categories.includes('7020'));

  const tested = await testIndexer(row);
  assert.equal(tested.ok, true);
});

test('a Prowlarr rejection says what Prowlarr said', async () => {
  const row = get("SELECT * FROM indexers WHERE type = 'prowlarr' AND prowlarr_id = 1");
  await assert.rejects(
    () => searchIndexer(row, 'broken query'),
    /HTTP 400 — Categories: The value '7000,7020' is not valid/
  );
});

test('an indexer disabled in Prowlarr is switched off here too', async () => {
  indexers = indexers.map((indexer) => (indexer.id === 2 ? { ...indexer, enable: false } : indexer));

  const result = await syncProwlarr();
  assert.equal(result.updated, 2);

  const row = get("SELECT * FROM indexers WHERE type = 'prowlarr' AND prowlarr_id = 2");
  assert.equal(row.enabled, 0);
  assert.equal(row.last_error, 'Disabled in Prowlarr');
});

test('an indexer deleted from Prowlarr stops answering searches', async () => {
  indexers = indexers.filter((indexer) => indexer.id !== 2);

  const result = await syncProwlarr();
  assert.ok(result.disabled >= 1 || result.updated === 1);

  const row = get("SELECT * FROM indexers WHERE type = 'prowlarr' AND prowlarr_id = 2");
  assert.equal(row.enabled, 0);
});

test('the status reports what is configured', () => {
  const status = prowlarrStatus();
  assert.equal(status.configured, true);
  assert.equal(status.hasKey, true);
  assert.equal(status.synced, 2);

  setSettings({ prowlarrApiKey: '' });
  assert.equal(prowlarrStatus().configured, false);
});

test.after(async () => { await close(); });
