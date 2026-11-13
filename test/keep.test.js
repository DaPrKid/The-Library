import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keepMetadata } from '../server/keep.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-keep-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

test('an empty catalogue result does not wipe stored metadata', () => {
  const book = {
    title: 'The Lord of the Rings',
    overview: 'A hobbit inherits a ring.',
    cover_url: 'https://covers.example/lotr.jpg',
    release_date: '1954-07-29',
    series: 'The Lord of the Rings',
    series_index: '1-3',
    publisher: 'Allen & Unwin',
    isbn: '9780618640157',
  };
  const kept = keepMetadata(book, {
    title: '',
    overview: '   ',
    coverUrl: '',
    releaseDate: null,
    series: '',
    seriesIndex: '',
    publisher: '',
    isbn: '',
  });
  assert.equal(kept.overview, book.overview);
  assert.equal(kept.cover_url, book.cover_url);
  assert.equal(kept.release_date, book.release_date);
  assert.equal(kept.series, book.series);
  assert.equal(kept.publisher, book.publisher);
  assert.equal(kept.isbn, book.isbn);
  assert.equal(kept.title, book.title);
});

test('a real catalogue result still replaces a filename title', () => {
  const kept = keepMetadata(
    { title: 'The Reformatory_ A Novel - Tananarive Due', overview: '', cover_url: '' },
    { title: 'The Reformatory', overview: 'A novel.', coverUrl: 'https://covers.example/r.jpg', releaseDate: '2023-10-31' }
  );
  assert.equal(kept.title, 'The Reformatory');
  assert.equal(kept.overview, 'A novel.');
  assert.equal(kept.cover_url, 'https://covers.example/r.jpg');
  assert.equal(kept.release_date, '2023-10-31');
});
