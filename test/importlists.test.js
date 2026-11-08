import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-importlists-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const {
  parseCsv, parseImportList, previewImportList, applyImportList, parseFeed,
  createImportSource, syncImportSource,
} = await import('../server/importlists.js');
const { run, get, now } = await import('../server/db.js');

const GOODREADS = [
  'Title,Author,ISBN,ISBN13,My Rating,Exclusive Shelf,Date Read',
  '"The Long Earth","Pratchett, Terry",,9780062068682,4,read,2024/01/05',
  '"Good Omens, or: the nice one","Gaiman, Neil and Pratchett",,9780060853983,5,to-read,',
  '"The Long Earth","Pratchett, Terry",,9780062068682,4,read,2024/01/05',
  ',Nobody,,,1,to-read,',
].join('\r\n');

test('CSV parsing keeps quoted commas and survives CRLF', () => {
  const rows = parseCsv('Title,Author\r\n"A, B",C\r\n');
  assert.deepEqual(rows, [['Title', 'Author'], ['A, B', 'C']]);
  // An escaped quote inside a quoted field stays a quote.
  assert.deepEqual(parseCsv('Title\n"He said ""hi"""\n')[1], ['He said "hi"']);
});

test('a Goodreads export is understood, and duplicate rows collapse', () => {
  const parsed = parseImportList(GOODREADS);
  assert.equal(parsed.source, 'goodreads');
  // The duplicate row and the row without a title are both gone.
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.records[0].title, 'The Long Earth');
  assert.equal(parsed.records[0].author, 'Pratchett, Terry');
  assert.equal(parsed.records[0].isbn, '9780062068682');
  assert.equal(parsed.records[0].shelf, 'read');
  assert.equal(parsed.records[1].title, 'Good Omens, or: the nice one');
  assert.equal(parsed.records[1].author, 'Gaiman, Neil and Pratchett');
});

test('a StoryGraph export is recognised, and a file without a title column is refused', () => {
  const storygraph = 'Title,Authors,ISBN/UID,Format,Read Status\nPiranesi,Susanna Clarke,9781635575637,paperback,read\n';
  assert.equal(parseImportList(storygraph).source, 'storygraph');
  assert.equal(parseImportList(storygraph).records[0].shelf, 'read');

  assert.equal(parseImportList('Title,Writer\nA,B\n').error, undefined);
  assert.match(parseImportList('Just,Two\n1,2\n').error, /title column/i);
  assert.match(parseImportList('').error, /header row/i);
});

test('preview matches on title and author, then falls back to the title', () => {
  const preview = previewImportList(parseImportList(GOODREADS).records, [
    { id: 7, title: 'The Long Earth', author_name: 'Terry Pratchett' },
  ]);
  assert.equal(preview.summary.rows, 2);
  assert.equal(preview.summary.inLibrary, 1);
  assert.equal(preview.summary.newBooks, 1);
  assert.equal(preview.items[0].status, 'in-library');
  assert.equal(preview.items[0].bookId, 7);
  assert.equal(preview.items[1].status, 'new');
});

test('apply adds each book once, reusing one author, and never duplicates on a re-run', async () => {
  const calls = [];
  const resolve = async (record) => {
    calls.push(record.title);
    return {
      foreignId: `OL-${record.title.replace(/\W+/g, '-')}`,
      title: record.title,
      authorKey: 'OL-PRATCHETT',
      authorName: 'Terry Pratchett',
      releaseDate: null,
    };
  };

  const first = await applyImportList(parseImportList(GOODREADS).records, { resolve });
  assert.equal(first.added, 2);
  assert.equal(first.failed, 0);
  assert.equal(get('SELECT COUNT(*) AS n FROM books').n, 2);
  assert.equal(get('SELECT COUNT(*) AS n FROM authors').n, 1);

  const second = await applyImportList(parseImportList(GOODREADS).records, { resolve });
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 2);
  assert.equal(get('SELECT COUNT(*) AS n FROM books').n, 2);
  // Already-owned rows are not looked up again.
  assert.deepEqual(calls, ['The Long Earth', 'Good Omens, or: the nice one']);
});

test('a row Open Library cannot find is reported instead of dropped', async () => {
  const result = await applyImportList(
    [{ line: 9, title: 'Nonexistent Book', author: 'Nobody', isbn: '', shelf: 'to-read' }],
    { resolve: async () => null }
  );
  assert.equal(result.failed, 1);
  assert.equal(result.items[0].status, 'unmatched');
});

test('an import is capped, and the cap is reported', async () => {
  const records = Array.from({ length: 5 }, (_, index) => ({
    line: index + 2, title: `Capped ${index}`, author: 'Someone', isbn: '', shelf: 'read',
  }));
  const result = await applyImportList(records, {
    limit: 2,
    resolve: async (record) => ({ foreignId: `OL-${record.title}`, title: record.title, authorName: 'Someone' }),
  });
  assert.equal(result.added, 2);
  assert.equal(result.truncated, true);
  assert.equal(get("SELECT COUNT(*) AS n FROM books WHERE title LIKE 'Capped %'").n, 2);
});

test('an RSS feed yields one record per book, including a title written as "by"', () => {
  const records = parseFeed(`<?xml version="1.0"?><rss><channel>
    <item><title>Piranesi</title><author>Susanna Clarke</author></item>
    <item><title>Piranesi</title><author>Susanna Clarke</author></item>
    <entry><title>The Left Hand of Darkness by Ursula K. Le Guin</title></entry>
  </channel></rss>`);
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], { title: 'Piranesi', author: 'Susanna Clarke', isbn: '', shelf: '' });
  assert.equal(records[1].title, 'The Left Hand of Darkness');
  assert.equal(records[1].author, 'Ursula K. Le Guin');
});

test('a saved list is fetched and the new rows are added', async () => {
  const list = createImportSource({
    name: 'Feed', url: 'https://lists.example/shelf.xml', kind: 'rss', intervalHours: 12,
  });
  const result = await syncImportSource(list.id, {
    fetchText: async () => '<rss><channel><item><title>Feed Book</title><author>Ada Lovelace</author></item></channel></rss>',
    resolve: async (record) => ({ foreignId: 'OL-FEED', title: record.title, authorName: record.author }),
  });
  assert.equal(result.added, 1);
  assert.equal(get("SELECT title FROM books WHERE foreign_id = 'OL-FEED'").title, 'Feed Book');
  assert.equal(get('SELECT last_added FROM import_lists WHERE id = ?', list.id).last_added, 1);
});

test('a list URL that is not http is refused', () => {
  assert.throws(() => createImportSource({ name: 'Local', url: 'file:///tmp/shelf.csv' }), /http/);
});
