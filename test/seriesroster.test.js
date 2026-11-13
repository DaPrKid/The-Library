import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dedupeBooks, orderSeriesGroups, penNameByline, pickGapVolume, seriesHeading, withHitYears } from '../server/seriesroster.js';
import { groupSeries, seriesHeading as shelfHeading } from '../web/src/lib/seriesGroups.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-series-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const harry = (n) => ({
  id: n,
  title: `Harry Potter ${n}`,
  foreign_id: `OL${n}W`,
  series: 'Harry Potter',
  series_index: String(n),
});

test('duplicate titles and work ids collapse to one volume', () => {
  const books = dedupeBooks([
    { id: 1, title: 'The Silkworm', foreign_id: 'OL1W', series_index: '2', hasFile: false },
    { id: 2, title: 'The silkworm', foreign_id: 'OL2W', series_index: '2', hasFile: true, cover_url: 'https://covers.example/silk.jpg' },
    { id: 3, title: 'The Silkworm', foreign_id: 'OL2W', series_index: '', hasFile: false },
  ]);
  assert.equal(books.length, 1);
  assert.equal(books[0].id, 2);
});

test('a complete series stays in order, with companions and a pen name after', () => {
  const volumes = [1, 2, 3, 4, 5, 6, 7].map(harry);
  const withDuplicate = [...volumes, { ...harry(2), id: 99, foreign_id: 'wd-Q2', hasFile: false }];
  const kept = dedupeBooks(withDuplicate);
  assert.equal(kept.length, 7);
  assert.deepEqual(
    [...kept].sort((a, b) => Number(a.series_index) - Number(b.series_index)).map((book) => book.series_index),
    ['1', '2', '3', '4', '5', '6', '7']
  );

  const groups = orderSeriesGroups([
    { name: 'Hogwarts Library Books', books: [{ series_index: '' }, { series_index: '' }] },
    { name: 'Harry Potter', books: volumes },
    { name: 'Cormoran Strike', books: [{ series_index: '1' }, { series_index: '2' }] },
  ]);
  assert.deepEqual(groups.map((group) => group.name), ['Harry Potter', 'Cormoran Strike', 'Hogwarts Library Books']);
  assert.equal(seriesHeading('Cormoran Strike', 'Robert Galbraith', 'J. K. Rowling'), 'Cormoran Strike · Robert Galbraith');
  assert.equal(penNameByline([
    { title: 'Troubled Blood', authorName: 'J. K. Rowling' },
    { title: 'Troubled Blood', authorName: 'Robert Galbraith' },
  ], ['Robert Galbraith'], 'Troubled Blood'), 'Robert Galbraith');
  assert.equal(penNameByline([
    { title: "Harry Potter and the Philosopher's Stone", authorName: 'J. K. Rowling' },
  ], ['Robert Galbraith'], "Harry Potter and the Philosopher's Stone"), '');
  assert.equal(seriesHeading('Harry Potter', 'J. K. Rowling', 'J. K. Rowling'), 'Harry Potter');
});

test('a missing History of Middle-earth volume is placed by the years Open Library knows', () => {
  const books = withHitYears([
    { title: 'The Lays of Beleriand', series_index: '3', release_date: '' },
    { title: 'The Lost Road and Other Writings', series_index: '5', release_date: '' },
  ], [
    { title: 'The Lays of Beleriand', releaseDate: '1985-01-01' },
    { title: 'The Lost Road and Other Writings', releaseDate: '1987-01-01' },
  ]);
  const pick = pickGapVolume(books, [
    { title: 'The Shaping of Middle-earth', foreignId: 'OL4W', releaseDate: '1986-01-01', language: ['eng'] },
    { title: 'The Complete History of Middle-earth', foreignId: 'OLX', releaseDate: '1986-01-01', language: ['eng'] },
  ], 4);
  assert.equal(pick.title, 'The Shaping of Middle-earth');
  assert.equal(pick.seriesIndex, '4');
});

test('a publication year between neighbours fills the missing Strike volume', () => {
  const books = [
    { title: 'Troubled Blood', series_index: '5', release_date: '2020-09-15' },
    { title: 'The Running Grave', series_index: '7', release_date: '2023-09-26' },
  ];
  const pick = pickGapVolume(books, [
    { title: 'Sangre Turbia', foreignId: 'OL35349703W', releaseDate: '2021-01-01', coverUrl: '', language: ['spa'] },
    { title: 'Ink Black Heart', foreignId: 'OL37953261W', releaseDate: '2022-01-01', coverUrl: '', language: ['eng'] },
    { title: 'The Ink Black Heart', foreignId: 'OL28965062W', releaseDate: '2023-01-01', coverUrl: 'https://covers.openlibrary.org/b/id/15123655-L.jpg', language: ['eng'] },
    { title: 'Iraq', foreignId: 'OL7006348W', releaseDate: '2004-01-01', coverUrl: '', language: ['eng'] },
  ], 6);
  assert.equal(pick.title, 'The Ink Black Heart');
  assert.equal(pick.seriesIndex, '6');
  assert.equal(pick.coverUrl, 'https://covers.openlibrary.org/b/id/15123655-L.jpg');
  assert.equal(pick.releaseDate, '2022-01-01');
  assert.equal(pickGapVolume([...books, { title: 'The Ink Black Heart', series_index: '6', release_date: '2022-01-01' }], [], 6), null);
});

test('the shelf shows one Silkworm and labels the pen-name series', () => {
  const potter = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    title: `Harry Potter ${n}`, series: 'Harry Potter', series_index: String(n), foreign_id: `OL${n}W`,
  }));
  const grouped = groupSeries([
    { title: 'The Silkworm', series: 'Cormoran Strike', series_index: '2', foreign_id: 'OL20W', series_by: 'Robert Galbraith' },
    { title: 'The Silkworm', series: 'Cormoran Strike', series_index: '2', foreign_id: 'OL21W', series_by: 'Robert Galbraith' },
    { title: "The Cuckoo's Calling", series: 'Cormoran Strike', series_index: '1', foreign_id: 'OL22W', series_by: 'Robert Galbraith' },
    { title: 'Fantastic Beasts and Where to Find Them', series: 'Hogwarts Library Books', series_index: '1', foreign_id: 'OL30W' },
    { title: 'Fantastic Beasts and Where to Find Them', series: 'Hogwarts Library Books', series_index: '1', foreign_id: 'OL31W' },
    { title: 'Quidditch Through the Ages', series: 'Hogwarts Library Books', series_index: '2', foreign_id: 'OL32W' },
    ...potter,
  ]);
  assert.deepEqual(grouped.series.map((group) => group.name), ['Harry Potter', 'Cormoran Strike', 'Hogwarts Library Books']);
  assert.equal(grouped.series[1].books.length, 2);
  assert.equal(grouped.series[2].books.length, 2);
  assert.equal(shelfHeading(grouped.series[1].name, grouped.series[1].byline, 'J. K. Rowling'), 'Cormoran Strike · Robert Galbraith');
  assert.deepEqual(grouped.series[0].books.map((book) => book.series_index), ['1', '2', '3', '4', '5', '6', '7']);
});

test('an unordered series is numbered from publication dates and file-less duplicates go', async () => {
  const { run, all, now } = await import('../server/db.js');
  const { assignDateOrder, collapseAuthorDuplicates } = await import('../server/seriesexpand.js');
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, folder, added_at) VALUES(?,?,?,?,?,?)',
    'OL23919A', 'J. K. Rowling', 'Rowling, J. K.', 1, '', now()
  ).lastInsertRowid);
  const add = (title, date, foreignId) => Number(run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, series, series_index, release_date, monitored, status, added_at)
     VALUES(?,?,?,?, 'Hogwarts Library Books', '', ?, 0, 'wanted', ?)`,
    authorId, foreignId, title, title.toLowerCase(), date, now()
  ).lastInsertRowid);
  add('Quidditch Through the Ages', '2001-11-01', 'OL8119615W');
  const beasts = add('Fantastic Beasts and Where to Find Them', '2001-03-01', 'OL1W');
  add('Fantastic Beasts and Where to Find Them', '2001-03-01', 'OL1W-dup');
  add('The Tales of Beedle the Bard', '2008-12-04', 'OL2W');
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    beasts, path.join(dir, 'beasts.epub'), 10, 'epub', 'on-disk', now());

  collapseAuthorDuplicates(authorId);
  assert.equal(assignDateOrder(authorId), 3);
  const rows = all('SELECT title, series_index FROM books WHERE author_id = ? ORDER BY series_index, title', authorId);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.title), [
    'Fantastic Beasts and Where to Find Them',
    'Quidditch Through the Ages',
    'The Tales of Beedle the Bard',
  ]);
  assert.deepEqual(rows.map((row) => row.series_index), ['1', '2', '3']);
});
