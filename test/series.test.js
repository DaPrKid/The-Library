import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-series-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const { resolveSeries, repairSeries, booksNeedingSeries, repairSeriesForAuthors } = await import('../server/series.js');

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  'OL7A', 'Brandon Sanderson', 'Sanderson, Brandon', '', '', 1, '', now()
).lastInsertRowid);

const addBook = (foreignId, title) => Number(run(
  `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
     monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  authorId, foreignId, title, title.toLowerCase(), '2006-07-01', '', '', 1, 'wanted', now()
).lastInsertRowid);

const noCatalogue = { catalogue: async () => ({ entries: new Map() }) };
// No printing names a series in these cases, unless a test says otherwise.
const noPrinting = { printingSeries: async () => null };

test('a series on the work record is stored and the book is marked checked', async () => {
  const id = addBook('OL1001W', 'The Final Empire');
  const result = await resolveSeries(id, {
    workDetails: async () => ({ series: 'Mistborn', seriesIndex: '1', seriesRef: 'Q123' }),
    ...noCatalogue,
    ...noPrinting,
  });

  assert.equal(result.changed, true);
  const book = get('SELECT * FROM books WHERE id = ?', id);
  assert.equal(book.series, 'Mistborn');
  assert.equal(book.series_index, '1');
  assert.equal(book.series_checked, 1);
});

test('Wikidata fills in a series Open Library does not know', async () => {
  const id = addBook('OL1002W', 'The Well of Ascension');
  const result = await resolveSeries(id, {
    workDetails: async () => ({ series: '', seriesIndex: '', seriesRef: '' }),
    catalogue: async () => ({
      // normTitle drops the leading article, which is how the catalogue is keyed.
      entries: new Map([['well of ascension', { series: 'Mistborn', seriesIndex: '2', seriesRef: 'Q123' }]]),
    }),
    ...noPrinting,
  });

  assert.equal(result.changed, true);
  assert.equal(get('SELECT series FROM books WHERE id = ?', id).series, 'Mistborn');
});

test('a standalone novel is marked answered instead of asked again', async () => {
  const id = addBook('OL1003W', 'Elantris');
  const first = await resolveSeries(id, {
    workDetails: async () => ({ series: '', seriesIndex: '', seriesRef: '' }),
    ...noCatalogue,
    ...noPrinting,
  });
  assert.equal(first.reason, 'no series');

  let asked = false;
  await resolveSeries(id, { workDetails: async () => { asked = true; return null; }, ...noCatalogue, ...noPrinting });
  assert.equal(asked, false, 'a checked book is not looked up again');
});

test('a failed lookup leaves the book queued for the next pass', async () => {
  const id = addBook('OL1004W', 'The Hero of Ages');
  const result = await resolveSeries(id, {
    workDetails: async () => null,
    catalogue: async () => null,
    ...noPrinting,
  });

  assert.equal(result.reason, 'lookup failed');
  assert.equal(get('SELECT series_checked FROM books WHERE id = ?', id).series_checked, 0);
});

test('a book edited by hand is never touched', async () => {
  const id = addBook('OL1005W', 'Edited Book');
  run('UPDATE books SET metadata_locked = 1 WHERE id = ?', id);
  const result = await resolveSeries(id, {
    workDetails: async () => ({ series: 'Wrong', seriesIndex: '9' }),
    ...noCatalogue,
    ...noPrinting,
  });

  assert.equal(result.reason, 'locked');
  assert.equal(get('SELECT series FROM books WHERE id = ?', id).series, null);
});

test('the repair pass works through unresolved books once', async () => {
  const first = addBook('OL1006W', 'Pass One');
  const second = addBook('OL1007W', 'Pass Two');
  const seen = [];
  const summary = await repairSeries({
    budgetMs: 5000,
    resolve: async (id) => {
      seen.push(id);
      run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?', now(), id);
      return { changed: true };
    },
  });

  assert.ok(seen.includes(first) && seen.includes(second));
  assert.equal(new Set(seen).size, seen.length, 'no book is resolved twice in one pass');
  assert.equal(summary.checked, seen.length);
  assert.equal(summary.updated, seen.length);
  assert.ok(booksNeedingSeries().length <= 1, 'only the failed lookup is left');
});

test('a series named only by a printing is found', async () => {
  const id = addBook('OL1008W', 'Wicked');
  const result = await resolveSeries(id, {
    workDetails: async () => ({ series: '', seriesIndex: '', seriesRef: '' }),
    catalogue: async () => ({ entries: new Map() }),
    printingSeries: async () => ({ series: 'Wicked Trilogy', seriesIndex: '1' }),
  });

  assert.equal(result.changed, true);
  const book = get('SELECT * FROM books WHERE id = ?', id);
  assert.equal(book.series, 'Wicked Trilogy');
  assert.equal(book.series_index, '1');
  assert.ok(book.series_checked_at, 'the answer is stamped for the monthly revisit');
});

test('a book with no series is asked about again after a month', () => {
  const recent = addBook('OL1009W', 'Recent Check');
  const old = addBook('OL1010W', 'Old Check');
  run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?', now(), recent);
  run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE id = ?',
    new Date(Date.now() - 40 * 86_400_000).toISOString(), old);

  const ids = booksNeedingSeries(50).map((row) => row.id);
  assert.ok(!ids.includes(recent), 'a fresh answer is not asked again');
  assert.ok(ids.includes(old), 'a month-old answer is asked again');
});

test('the series pass covers every author that has a gap', async () => {
  const otherId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
    'OL8A', 'Jennifer L. Armentrout', 'Armentrout, Jennifer L.', '', '', 1, '', now()
  ).lastInsertRowid);
  run(`INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url,
     monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    otherId, 'OL1011W', 'Wicked', 'wicked', '2014-11-03', '', '', 1, 'wanted', now());

  const asked = [];
  const summary = await repairSeriesForAuthors({
    limit: 10,
    budgetMs: 5000,
    enrich: async (id) => {
      asked.push(id);
      run('UPDATE books SET series_checked = 1, series_checked_at = ? WHERE author_id = ? AND series_checked = 0', now(), id);
      return { series: 1, checked: 1, pending: 0 };
    },
  });

  assert.ok(asked.includes(authorId), 'the first author is covered');
  assert.ok(asked.includes(otherId), 'the second author is covered');
  assert.equal(summary.authors, asked.length);
  assert.equal(new Set(asked).size, asked.length, 'an author is asked once per pass');
});

test('edition and format notes do not hide a real series volume', async () => {
  const { isSeriesVolume } = await import('../server/seriescatalogue.js');
  assert.equal(isSeriesVolume('A Series of Unfortunate Events #7: the Vile Village [Netflix Tie-In Edition]'), true);
  assert.equal(isSeriesVolume('The Austere Academy CD'), true);
  assert.equal(isSeriesVolume('Obsidian (Special Edition)'), false);
  assert.equal(isSeriesVolume('The Ominous Omnibus'), false);
});

test('one series keeps one name, whatever the printing wrote', async () => {
  const { cleanSeriesName } = await import('../server/metadata.js');
  assert.equal(cleanSeriesName('Covenant'), 'Covenant');
  assert.equal(cleanSeriesName('Covenant series'), 'Covenant');
  assert.equal(cleanSeriesName('Covenant / Jennifer L. Armentrout'), 'Covenant');
  assert.equal(cleanSeriesName('The Harbinger,'), 'The Harbinger');
  assert.equal(cleanSeriesName('#Jennifer'), '');
  assert.equal(cleanSeriesName('Wicked Trilogy'), 'Wicked Trilogy');
});

test('a volume written in words becomes the series index', async () => {
  const { cleanSeriesName } = await import('../server/metadata.js');
  assert.equal(cleanSeriesName('A de Vincent'), 'de Vincent');
  assert.equal(cleanSeriesName('A Song of Ice and Fire'), 'A Song of Ice and Fire');
  assert.equal(cleanSeriesName('Dark Elements, Band 1'), 'Dark Elements, Band 1');
});
