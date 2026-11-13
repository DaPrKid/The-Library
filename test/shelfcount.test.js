import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cardLine } from '../web/src/lib/cardLine.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-shelf-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { run, now } = await import('../server/db.js');
const { shelfBookCount, catalogueBookCount } = await import('../server/api.js');

const authorId = Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, monitored, folder, added_at) VALUES(?,?,?,?,?,?)',
  'OL1A', 'Several', 'Several', 1, '', now()
).lastInsertRowid);

const add = (title, date, monitored) => Number(run(
  `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, monitored, status, added_at)
   VALUES(?,?,?,?,?,?,?,?)`,
  authorId, title, title, title.toLowerCase(), date, monitored, 'wanted', now()
).lastInsertRowid);

test('each library card uses that book’s own year', () => {
  const lines = [
    cardLine({ author_name: 'J. K. Rowling', release_date: '1997-06-26' }),
    cardLine({ author_name: 'Stephen King', release_date: '1987-06-08' }),
    cardLine({ author_name: 'Tananarive Due', release_date: '2023-10-31' }),
    cardLine({ author_name: 'Rebecca Yarros', release_date: '2022-04-05' }),
  ];
  assert.deepEqual(lines, [
    'J. K. Rowling · 1997',
    'Stephen King · 1987',
    'Tananarive Due · 2023',
    'Rebecca Yarros · 2022',
  ]);
});

test('the shelf count ignores catalogue rows that are neither monitored nor filed', () => {
  const monitored = add('Harry Potter', '1997-06-26', 1);
  const filed = add('Misery', '1987-06-08', 0);
  add('Catalogue only', '2001-01-01', 0);
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    filed, path.join(dir, 'misery.epub'), 10, 'epub', 'on-disk', now());
  assert.equal(shelfBookCount(), 2);
  assert.equal(catalogueBookCount(), 1);
  assert.notEqual(monitored, filed);
});
