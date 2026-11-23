import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-manual-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { guessFromPath } = await import('../server/manual.js');

const root = path.join(dir, 'downloads');
const guess = (relative) => guessFromPath(path.join(root, relative), root);

test('reads the author from either side of the dash', () => {
  assert.deepEqual(guess('A Kingdom of Flesh and Fire - Jennifer L Armentrout.epub'),
    { title: 'A Kingdom of Flesh and Fire', author: 'Jennifer L Armentrout' });
  assert.deepEqual(guess('Brandon Sanderson - Mistborn.epub'),
    { title: 'Mistborn', author: 'Brandon Sanderson' });
});

test('drops the series segment release groups put between title and author', () => {
  const { title, author } = guess('A Soul of Ash and Blood - A Blood and Ash N - Jennifer L Armentrout.epub');
  assert.equal(author, 'Jennifer L Armentrout');
  assert.match(title, /^A Soul of Ash and Blood/);
});

test('falls back to the containing folders for Author/Title files', () => {
  assert.deepEqual(guess('J. R. R. Tolkien/The Fellowship of the Ring (1954)/book.epub'),
    { title: 'The Fellowship of the Ring', author: 'J. R. R. Tolkien' });
});

test('keeps a filename with no author in it as the title', () => {
  assert.deepEqual(guess('9780441013593.epub'), { title: '9780441013593', author: '' });
});
