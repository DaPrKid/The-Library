import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-indexers-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { rankReleases, parseNewznab, cleanQuery, detectFormat, recordHealth, clearQuarantine, QUARANTINE_THRESHOLD } =
  await import('../server/indexers.js');
const { run, get, now } = await import('../server/db.js');

test('format beats indexer priority', () => {
  const releases = [
    { title: 'pdf from the best indexer', format: 'pdf', size: 5000, indexerId: 1 },
    { title: 'epub from a poor indexer', format: 'epub', size: 10, indexerId: 2 },
  ];
  const ranked = rankReleases(releases, 'epub,mobi,azw3,pdf', new Map([[1, 1], [2, 99]]));
  assert.equal(ranked[0].format, 'epub');
});

test('priority decides between releases in the same format', () => {
  const releases = [
    { title: 'same format, low priority', format: 'epub', size: 900, indexerId: 1 },
    { title: 'same format, high priority', format: 'epub', size: 100, indexerId: 2 },
    { title: 'same format, mid priority', format: 'epub', size: 400, indexerId: 3 },
  ];
  const ranked = rankReleases(releases, 'epub', new Map([[1, 30], [2, 5], [3, 20]]));
  assert.deepEqual(ranked.map((r) => r.indexerId), [2, 3, 1]);
});

test('size only breaks a tie between equal formats and priorities', () => {
  const releases = [
    { title: 'small', format: 'epub', size: 100, indexerId: 1 },
    { title: 'big', format: 'epub', size: 900, indexerId: 1 },
  ];
  assert.equal(rankReleases(releases, 'epub', new Map([[1, 10]]))[0].title, 'big');
});

test('unknown formats rank last and unknown priority defaults to 25', () => {
  const releases = [
    { title: 'weird', format: 'txt', size: 100, indexerId: null },
    { title: 'normal', format: 'epub', size: 1, indexerId: null },
  ];
  assert.equal(rankReleases(releases, 'epub')[0].title, 'normal');
});

test('parses a Newznab item into a release', () => {
  const xml = `<?xml version="1.0"?><rss><channel><item>
    <title>The Long Earth (2012) - Terry Pratchett.epub</title>
    <guid>abc-123</guid>
    <link>https://example.test/nzb/abc</link>
    <category>Books/Ebooks</category>
    <enclosure url="https://example.test/download/abc" length="1234" type="application/epub+zip"/>
    <newznab:attr name="size" value="1234"/>
  </item></channel></rss>`;
  const [release] = parseNewznab(xml);
  assert.equal(release.title, 'The Long Earth (2012) - Terry Pratchett.epub');
  assert.equal(release.guid, 'abc-123');
  assert.equal(release.downloadUrl, 'https://example.test/download/abc');
  assert.equal(release.size, 1234);
  assert.equal(release.format, 'epub');
});

test('cleans a title into a search query', () => {
  assert.equal(cleanQuery('The Long Earth (Long Earth, #1)'), 'The Long Earth');
  assert.equal(cleanQuery('The Long Earth: A Novel'), 'The Long Earth');
  // A one-word title keeps its subtitle, because the query would be too vague otherwise.
  assert.equal(cleanQuery('Mort: A Novel of Discworld'), 'Mort: A Novel of Discworld');
});

test('an indexer that keeps failing is switched off and can be brought back', () => {
  const id = Number(run(
    'INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'Flaky Indexer', 'newznab', 'https://example.test', '', '7000', 1, 20, now()
  ).lastInsertRowid);

  for (let attempt = 0; attempt < QUARANTINE_THRESHOLD; attempt += 1) {
    recordHealth({ id }, 'HTTP 500 from example.test');
  }

  const broken = get('SELECT * FROM indexers WHERE id = ?', id);
  assert.equal(broken.enabled, 0, 'a repeatedly failing indexer should stop being queried');
  assert.ok(broken.quarantined_at);
  assert.match(broken.quarantine_reason, /failed searches/);

  clearQuarantine(id);
  const recovered = get('SELECT * FROM indexers WHERE id = ?', id);
  assert.equal(recovered.enabled, 1);
  assert.equal(recovered.quarantined_at, null);
  assert.equal(recovered.fail_count, 0);

  // One success after a few failures must not disable anything.
  const healthy = Number(run(
    'INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'Healthy Indexer', 'newznab', 'https://example.test', '', '7000', 1, 20, now()
  ).lastInsertRowid);
  recordHealth({ id: healthy }, 'HTTP 500');
  recordHealth({ id: healthy }, null);
  assert.equal(get('SELECT enabled FROM indexers WHERE id = ?', healthy).enabled, 1);
});

test('detects format from a release title', () => {
  assert.equal(detectFormat('Some Book [PDF]'), 'pdf');
  assert.equal(detectFormat('Some Book.epub'), 'epub');
  assert.equal(detectFormat('Some Book'), 'epub');
});
