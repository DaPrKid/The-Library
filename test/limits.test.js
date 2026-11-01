import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-limits-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { rejectReason, rankReleases, searchAll } = await import('../server/indexers.js');

test('indexer limits reject the releases they are meant to', () => {
  const indexer = { min_seeders: 5, max_age_days: 30, max_size_mb: 100 };
  const base = { title: 'The Long Earth.epub', format: 'epub', size: 2 * 1024 * 1024, seeders: 10, pubDate: new Date().toISOString() };

  assert.equal(rejectReason(base, { formats: ['epub'], indexer }), null);
  assert.match(rejectReason({ ...base, seeders: 2 }, { formats: ['epub'], indexer }), /Fewer than 5 seeders/);
  assert.match(rejectReason({ ...base, size: 200 * 1024 * 1024 }, { formats: ['epub'], indexer }), /Larger than 100 MB/);
  assert.match(rejectReason({ ...base, pubDate: '2020-01-01T00:00:00Z' }, { formats: ['epub'], indexer }), /Older than 30 days/);
  // Zero means "no limit", which is the default on every indexer.
  assert.equal(rejectReason({ ...base, seeders: 0, size: 400 * 1024 * 1024, pubDate: '2020-01-01T00:00:00Z' },
    { formats: ['epub'], indexer: { min_seeders: 0, max_age_days: 0, max_size_mb: 0 } }), null);
});

test('the profile decides the format, and the media type decides audio vs ebook', () => {
  const release = { title: 'The Long Earth', format: 'mobi', size: 1 };
  assert.match(rejectReason(release, { formats: ['epub'] }), /MOBI is not in this quality profile/);
  assert.equal(rejectReason(release, { formats: ['mobi'] }), null);

  assert.match(rejectReason({ title: 'audiobook', format: 'mp3' }, { formats: ['mp3'], mediaType: 'ebook' }), /Audiobook, not an ebook/);
  assert.match(rejectReason({ title: 'ebook', format: 'epub' }, { formats: ['epub'], mediaType: 'audiobook' }), /Not an audiobook/);
  assert.equal(rejectReason({ title: 'audio', format: 'm4b' }, { formats: ['m4b'], mediaType: 'audiobook' }), null);
});

test('releases in the book language rank above the rest', () => {
  const releases = [
    { title: 'B', format: 'epub', size: 100, language: 'de' },
    { title: 'A', format: 'epub', size: 50, language: 'en' },
    { title: 'C', format: 'epub', size: 200 },
  ];
  const ranked = rankReleases(releases, 'epub', new Map(), { language: 'en' });
  assert.equal(ranked[0].language, 'en');
  // An unlabelled release sits between a language match and a mismatch.
  assert.deepEqual(ranked.map((row) => row.title), ['A', 'C', 'B']);
});

test('a search reports why releases were skipped', async () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item>
      <title>The Long Earth (2012) - Terry Pratchett.epub</title>
      <guid>good-1</guid>
      <enclosure url="http://127.0.0.1:PORT/good.nzb" length="2048" type="application/x-nzb" />
      <newznab:attr name="seeders" value="12" />
      <newznab:attr name="language" value="en" />
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
    <item>
      <title>The Long Earth (2012) - Terry Pratchett.epub</title>
      <guid>bad-seeders</guid>
      <enclosure url="http://127.0.0.1:PORT/bad.nzb" length="2048" type="application/x-nzb" />
      <newznab:attr name="seeders" value="1" />
      <pubDate>${new Date().toUTCString()}</pubDate>
    </item>
    <item>
      <title>The Long Earth (2012) - Terry Pratchett.pdf</title>
      <guid>bad-format</guid>
      <enclosure url="http://127.0.0.1:PORT/bad.pdf" length="2048" type="application/pdf" />
    </item>
  </channel></rss>`;

  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.end(xml.replaceAll('PORT', String(server.address().port)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const indexers = [{
    id: 91, name: 'Books NZB', type: 'newznab', url: `http://127.0.0.1:${server.address().port}`,
    api_key: 'k', categories: '7020', enabled: 1, priority: 10, min_seeders: 5, max_size_mb: 0, max_age_days: 0,
  }];

  const { releases, rejections } = await searchAll(indexers, 'The Long Earth', { formats: ['epub'] });
  assert.equal(releases.length, 1);
  assert.equal(releases[0].guid, 'good-1');
  assert.equal(releases[0].seeders, 12);
  assert.equal(releases[0].language, 'en');

  const reasons = rejections.map((row) => row.reason).join(' | ');
  assert.match(reasons, /Fewer than 5 seeders/);
  assert.match(reasons, /PDF is not in this quality profile/);

  await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
});
