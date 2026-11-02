import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-searchreason-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const { runAutoSearch } = await import('../server/autosearch.js');
const { createReleaseProfile } = await import('../server/releaseprofiles.js');

let server;
let feed = '';
let port = 0;

before(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.end(feed);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  // Only the local indexer may answer: the seeded Gutenberg one would reach for
  // the internet, and a timeout there would be reported as a failed search.
  run("UPDATE indexers SET enabled = 0 WHERE type = 'gutenberg'");
  run(
    'INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at) VALUES(?,?,?,?,?,1,10,?)',
    'Local NZB', 'newznab', `http://127.0.0.1:${port}`, 'k', '7020', now()
  );
  createReleaseProfile({ name: 'No German', excluded: ['german'] });
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

function addBook(title) {
  const author = run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    `OL-A-${title.replace(/\W+/g, '-')}`, 'Someone', 'Someone', now()
  );
  const book = run(
    "INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at) VALUES(?,?,?,?,1,'wanted',?)",
    Number(author.lastInsertRowid), `OL-W-${title.replace(/\W+/g, '-')}`, title, title.toLowerCase(), now()
  );
  return Number(book.lastInsertRowid);
}

test('a book whose only release is excluded stores the profile and the term', async () => {
  feed = `<?xml version="1.0"?><rss><channel><item>
    <title>Reason Book - German.epub</title>
    <guid>reason-1</guid>
    <enclosure url="http://example.test/a.nzb" length="2048" type="application/x-nzb" />
  </item></channel></rss>`;

  const bookId = addBook('Reason Book');
  const result = await runAutoSearch({ force: true });

  assert.equal(result.grabbed, 0);
  const reason = get('SELECT last_search_reason FROM books WHERE id = ?', bookId).last_search_reason;
  assert.match(reason, /release profile/i);
  assert.match(reason, /german/i);
  // The run's own summary carries the same explanation.
  assert.match(result.reasons[0], /^Reason Book: /);
});

test('an indexer with no results says so instead of saying nothing', async () => {
  feed = '<?xml version="1.0"?><rss><channel></channel></rss>';
  const bookId = addBook('Empty Book');
  await runAutoSearch({ force: true });
  assert.equal(get('SELECT last_search_reason FROM books WHERE id = ?', bookId).last_search_reason, 'No releases found');
});

test('a run that grabbed nothing is written to history with the reason', async () => {
  const rows = get(
    "SELECT * FROM history WHERE event_type = 'autoSearch' ORDER BY id DESC LIMIT 1"
  );
  assert.ok(rows, 'expected an autoSearch history row');
  assert.match(rows.message, /grabbed nothing/i);
  assert.match(rows.message, /without a usable release/i);
});
