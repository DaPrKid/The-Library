import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-authorrefresh-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { refreshStaleAuthors, refreshIntervalHours, authorRefreshStatus } = await import('../server/authorrefresh.js');
const { run, get, now, setSettings } = await import('../server/db.js');

function addAuthor(name, { monitored = 1, lastRefresh = null } = {}) {
  const info = run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, last_refresh_at, added_at) VALUES(?,?,?,?,?,?)',
    `OL-${name.replace(/\W+/g, '-')}`, name, name, monitored, lastRefresh, now()
  );
  return Number(info.lastInsertRowid);
}

const due = addAuthor('Due Author');
addAuthor('Recent Author', { lastRefresh: now() });
const unmonitored = addAuthor('Unmonitored Author', { monitored: 0 });

test('the refresh interval defaults to a day, can be off, and is whole hours', () => {
  assert.equal(refreshIntervalHours({ refreshIntervalHours: '24' }), 24);
  assert.equal(refreshIntervalHours({ refreshIntervalHours: '0' }), 0);
  assert.equal(refreshIntervalHours({}), 24);
  assert.equal(refreshIntervalHours({ refreshIntervalHours: 'nonsense' }), 24);
  assert.equal(refreshIntervalHours({ refreshIntervalHours: '6.9' }), 6);
  assert.equal(refreshIntervalHours({ refreshIntervalHours: '-3' }), 24);
});

test('every author past the interval is refreshed, monitored first', async () => {
  const seen = [];
  const result = await refreshStaleAuthors({
    limit: 10,
    refresh: async (id) => {
      seen.push(id);
      return { key: 'OL-AUTHOR', added: id === due ? 2 : 0 };
    },
  });

  // An unmonitored author still gets a current catalogue; it just comes second.
  assert.deepEqual(seen, [due, unmonitored]);
  assert.equal(result.checked, 2);
  assert.equal(result.refreshed, 2);
  assert.equal(result.added, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.authors, ['Due Author (+2)']);
  // The attempt is recorded, so a quiet author is not re-checked every minute.
  assert.ok(get('SELECT last_refresh_at FROM authors WHERE id = ?', due).last_refresh_at);
});

test('a zero interval switches the schedule off unless it is forced', async () => {
  setSettings({ refreshIntervalHours: '0' });
  const off = await refreshStaleAuthors({ refresh: async () => ({ key: 'OL', added: 0 }) });
  assert.match(off.skipped, /off/i);
  assert.equal(authorRefreshStatus().enabled, false);

  const forced = await refreshStaleAuthors({ force: true, refresh: async () => ({ key: 'OL', added: 0 }) });
  assert.equal(forced.skipped, undefined);
  assert.equal(forced.checked, 0);
  setSettings({ refreshIntervalHours: '24' });
  assert.equal(authorRefreshStatus().enabled, true);
});

test('an author the metadata sources cannot find is counted as failed, not as refreshed', async () => {
  addAuthor('Missing Author');
  const result = await refreshStaleAuthors({ limit: 1, force: true, refresh: async () => ({ key: null, added: 0 }) });
  assert.equal(result.failed, 1);
  assert.equal(result.refreshed, 0);
  assert.match(result.errors[0], /not found in Hardcover or Open Library/i);
});

test('a failing refresh does not abort the rest of the batch', async () => {
  addAuthor('Broken Author');
  addAuthor('Working Author');
  const result = await refreshStaleAuthors({
    limit: 5,
    force: true,
    refresh: async (id) => {
      const author = get('SELECT name FROM authors WHERE id = ?', id);
      if (author.name === 'Broken Author') throw new Error('network down');
      return { key: 'OL', added: 1 };
    },
  });
  assert.equal(result.failed, 1);
  assert.ok(result.refreshed >= 1);
  assert.match(result.errors.join(' '), /network down/);
  assert.ok(result.added >= 1);
});
