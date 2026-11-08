import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-failures-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { handleFailedDownload, removeConfirmedUsenet } = await import('../server/failures.js');
const { grabRelease } = await import('../server/grab.js');
const { importRelease } = await import('../server/queue.js');
const { runAutoSearch, nextAutoSearch, autoSearchState } = await import('../server/autosearch.js');

const { run, get, now, setSettings } = db;

function authorAndBook({ title, status = 'wanted' }) {
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    `OL-${Math.random()}`, 'Terry Pratchett', 'Pratchett, Terry', now()
  ).lastInsertRowid);
  const bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, last_search_at) VALUES(?,?,?,?,1,?,?,?)',
    authorId, `W-${Math.random()}`, title, title.toLowerCase(), status, now(), now()
  ).lastInsertRowid);
  return { authorId, bookId };
}

function queueRow(bookId, { guid, clientId = null, clientType = 'builtin', title = 'Bad Release.epub' }) {
  const id = Number(run(
    `INSERT INTO queue(book_id, book_title, author_name, title, client_id, size, download_url, guid, format, progress, status, added_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    bookId, 'The Long Earth', 'Terry Pratchett', title, clientId, 10, 'http://example.test/x', guid, 'epub', 0, 'downloading', now(), now()
  ).lastInsertRowid);
  return { id, book_id: bookId, book_title: 'The Long Earth', title, guid, client_id: clientId, client_type: clientType };
}

test('a failed built-in download is blocklisted and queued for another release', () => {
  const { bookId } = authorAndBook({ title: 'Replace Me', status: 'downloading' });
  const outcome = handleFailedDownload(queueRow(bookId, { guid: 'builtin-bad' }));

  assert.equal(outcome.blocklisted, true);
  assert.equal(outcome.redownload, true);
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'wanted');
  assert.equal(get('SELECT failed_grabs FROM books WHERE id = ?', bookId).failed_grabs, 1);
  assert.ok(get('SELECT redownload_at FROM books WHERE id = ?', bookId).redownload_at);
  assert.equal(get('SELECT last_search_at FROM books WHERE id = ?', bookId).last_search_at, null);
  assert.equal(get("SELECT status FROM queue WHERE guid = 'builtin-bad'").status, 'failed');
  assert.ok(get("SELECT id FROM blocklist WHERE guid = 'builtin-bad'"));
  assert.match(get('SELECT last_search_reason FROM books WHERE id = ?', bookId).last_search_reason, /another release/i);
});

test('an upgrade that fails goes back to available instead of staying on downloading', () => {
  const { bookId } = authorAndBook({ title: 'Already Here', status: 'downloading' });
  const file = path.join(process.env.LIBRARY_PATH, 'Already Here.epub');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'epub');
  run(
    'INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    bookId, file, 4, 'epub', 'default', now()
  );

  handleFailedDownload(queueRow(bookId, { guid: 'upgrade-bad' }));
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'available');
});

test('a torrent the client reports as an error is blocklisted', () => {
  const clientId = Number(run(
    'INSERT INTO clients(name, type, host, port, enabled, added_at) VALUES(?,?,?,?,1,?)',
    'qBit', 'qbittorrent', '127.0.0.1', 8080, now()
  ).lastInsertRowid);
  const { bookId } = authorAndBook({ title: 'Torrent Book', status: 'downloading' });
  const outcome = handleFailedDownload(
    queueRow(bookId, { guid: 'torrent-bad', clientId, clientType: '' }),
    'qBittorrent state: error'
  );

  assert.equal(outcome.blocklisted, true);
  assert.equal(outcome.redownload, true);
  assert.equal(outcome.remove, false);
  assert.ok(get("SELECT id FROM blocklist WHERE guid = 'torrent-bad'"));
  assert.ok(get('SELECT redownload_at FROM books WHERE id = ?', bookId).redownload_at);
  assert.equal(get('SELECT status FROM books WHERE id = ?', bookId).status, 'wanted');
});

test('a client that never answered does not burn the release', () => {
  const { bookId } = authorAndBook({ title: 'Silent Client', status: 'downloading' });
  const outcome = handleFailedDownload(
    queueRow(bookId, { guid: 'silent-release' }),
    'connect ECONNREFUSED',
    { replace: false }
  );
  assert.equal(outcome.blocklisted, false);
  assert.equal(get("SELECT id FROM blocklist WHERE guid = 'silent-release'"), undefined);
  assert.equal(get('SELECT failed_grabs FROM books WHERE id = ?', bookId).failed_grabs, 0);
});

test('replacement stops once the attempt limit is reached', () => {
  setSettings({ failedDownloadLimit: '2' });
  const { bookId } = authorAndBook({ title: 'Give Up', status: 'downloading' });
  run('UPDATE books SET failed_grabs = 1 WHERE id = ?', bookId);
  const outcome = handleFailedDownload(queueRow(bookId, { guid: 'limit-bad' }), 'still broken');
  assert.equal(outcome.redownload, false);
  assert.equal(outcome.blocklisted, true);
  assert.equal(get('SELECT redownload_at FROM books WHERE id = ?', bookId).redownload_at, null);
  assert.match(get('SELECT last_search_reason FROM books WHERE id = ?', bookId).last_search_reason, /stopped looking/i);
  setSettings({ failedDownloadLimit: '3' });
});

test('a successful import clears the failure count', async () => {
  const { bookId } = authorAndBook({ title: 'Imported After', status: 'downloading' });
  run('UPDATE books SET failed_grabs = 2, redownload_at = ? WHERE id = ?', now(), bookId);
  const source = path.join(process.env.DOWNLOADS_PATH, 'after', 'book.epub');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'epub bytes');
  const row = queueRow(bookId, { guid: 'will-import', title: 'Imported After.epub' });
  await importRelease({ ...row, book_id: bookId }, source, 'epub');
  const book = get('SELECT status, failed_grabs, redownload_at FROM books WHERE id = ?', bookId);
  assert.equal(book.status, 'available');
  assert.equal(book.failed_grabs, 0);
  assert.equal(book.redownload_at, null);
});

test('adding a release the built-in client cannot fetch blocklists it', async () => {
  const { bookId } = authorAndBook({ title: 'Unreachable' });
  await assert.rejects(
    () => grabRelease(bookId, {
      downloadUrl: 'http://127.0.0.1:1/missing.epub',
      guid: 'grab-bad',
      title: 'Unreachable.epub',
      format: 'epub',
      protocol: 'direct',
    }, null),
    /ECONNREFUSED|fetch failed|Download failed/i
  );
  assert.equal(get("SELECT status FROM queue WHERE guid = 'grab-bad'").status, 'failed');
  assert.ok(get("SELECT id FROM blocklist WHERE guid = 'grab-bad'"));
  assert.ok(get('SELECT redownload_at FROM books WHERE id = ?', bookId).redownload_at);
});

test('a replacement search ignores the cooldown and leaves other books alone', async () => {
  run('UPDATE books SET redownload_at = NULL');
  run("UPDATE indexers SET enabled = 0");
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.end('<?xml version="1.0"?><rss><channel></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  run(
    'INSERT INTO indexers(name, type, url, api_key, categories, enabled, priority, added_at) VALUES(?,?,?,?,?,1,10,?)',
    'Local', 'newznab', `http://127.0.0.1:${port}`, 'k', '7020', now()
  );

  const due = authorAndBook({ title: 'Due Replacement' });
  const other = authorAndBook({ title: 'Not This Pass' });
  run('UPDATE books SET last_search_at = NULL WHERE id = ?', other.bookId);
  const past = new Date(Date.now() - 60_000).toISOString();
  run('UPDATE books SET redownload_at = ?, last_search_at = ? WHERE id = ?', past, now(), due.bookId);

  autoSearchState.lastRunAt = now();
  assert.equal(nextAutoSearch(), 'redownload');

  const summary = await runAutoSearch({ redownloadOnly: true, force: true });
  assert.equal(summary.searched, 1);
  assert.equal(summary.notFound, 1);
  assert.equal(get('SELECT redownload_at FROM books WHERE id = ?', due.bookId).redownload_at, null);
  assert.equal(get('SELECT last_search_at FROM books WHERE id = ?', other.bookId).last_search_at, null);
  // The replacement pass must not postpone the scheduled search.
  assert.equal(autoSearchState.lastRunAt !== null, true);

  server.closeAllConnections?.();
  server.close();
});

test('a confirmed SABnzbd failure is deleted from the queue and the history', async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"status":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const clientId = Number(run(
    'INSERT INTO clients(name, type, host, port, password, enabled, added_at) VALUES(?,?,?,?,?,1,?)',
    'SAB', 'sabnzbd', '127.0.0.1', port, 'key', now()
  ).lastInsertRowid);
  const { bookId } = authorAndBook({ title: 'Sab Failed', status: 'downloading' });
  const row = queueRow(bookId, { guid: 'sab-bad', clientId, clientType: 'sabnzbd' });
  run('UPDATE queue SET download_id = ? WHERE id = ?', 'nzo-1', row.id);
  const outcome = handleFailedDownload({ ...row, download_id: 'nzo-1' }, 'SABnzbd status: Failed');
  assert.equal(outcome.remove, true);
  assert.equal(outcome.blocklisted, true);
  assert.equal(await removeConfirmedUsenet({ ...row, download_id: 'nzo-1' }, outcome), true);
  const joined = hits.join('\n');
  assert.match(joined, /mode=queue/);
  assert.match(joined, /name=delete/);
  assert.match(joined, /del_files=1/);
  assert.match(joined, /mode=history/);
  server.closeAllConnections?.();
  server.close();
});

test('turning automatic search off drops a pending replacement', () => {
  const { bookId } = authorAndBook({ title: 'Dropped' });
  const past = new Date(Date.now() - 1000).toISOString();
  run('UPDATE books SET redownload_at = ? WHERE id = ?', past, bookId);
  setSettings({ autoSearch: 'false' });
  autoSearchState.running = false;
  autoSearchState.lastRunAt = now();
  assert.equal(nextAutoSearch(), 'skip');
  assert.equal(get('SELECT redownload_at FROM books WHERE id = ?', bookId).redownload_at, null);
  setSettings({ autoSearch: 'true' });
});
