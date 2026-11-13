import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-disk-'));
const books = path.join(dir, 'books');
const audio = path.join(dir, 'audiobooks');
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = books;
process.env.AUDIOBOOKS_PATH = audio;
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const { listCandidates, adoptAsNew, applyManualImport } = await import('../server/manual.js');

test('flat files on both shelves are listed and adopted without moving them', async () => {
  fs.mkdirSync(books, { recursive: true });
  fs.mkdirSync(audio, { recursive: true });
  const epub = path.join(books, 'Misery.epub');
  const mp3 = path.join(audio, 'Cybersecurity All-in-One for Dummies.mp3');
  fs.writeFileSync(epub, Buffer.alloc(32, 1));
  fs.writeFileSync(mp3, Buffer.alloc(64, 2));

  const listed = await listCandidates();
  const names = listed.files.map((file) => file.relative).sort();
  assert.deepEqual(names, ['Cybersecurity All-in-One for Dummies.mp3', 'Misery.epub']);
  const misery = listed.files.find((file) => file.relative === 'Misery.epub');
  assert.equal(misery.source, 'library');
  assert.equal(misery.mediaType, 'ebook');
  assert.equal(misery.guess.author, '');
  const cyber = listed.files.find((file) => file.relative.endsWith('.mp3'));
  assert.equal(cyber.mediaType, 'audiobook');

  await assert.rejects(() => adoptAsNew({ path: epub }), /no author match/);
  const added = await adoptAsNew({ path: epub, authorName: 'Stephen King', title: 'Misery' });
  assert.equal(added.moved, false);
  assert.equal(added.author, 'Stephen King');
  assert.equal(added.title, 'Misery');
  assert.equal(fs.existsSync(epub), true);
  assert.equal(get('SELECT path FROM book_files WHERE book_id = ?', added.bookId).path, epub);
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', added.bookId).monitored, 0);

  const audioBook = await adoptAsNew({ path: mp3, title: 'Cybersecurity All-in-One for Dummies', authorName: 'Joseph Steinberg' });
  assert.equal(audioBook.mediaType, 'audiobook');
  assert.equal(fs.statSync(mp3).size, 64);
});

test('a tied title is not offered as a confident match', async () => {
  const author = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    'OL-A', 'Two Authors', 'Authors, Two', now()
  ).lastInsertRowid);
  for (const title of ['Same Title', 'Same Title']) {
    run(
      "INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,'wanted',?,?)",
      author, `W-${Math.random()}`, title, 'same title', now(), 'ebook'
    );
  }
  const file = path.join(books, 'Same Title.epub');
  fs.writeFileSync(file, 'x');
  const listed = await listCandidates();
  const row = listed.files.find((entry) => entry.relative === 'Same Title.epub');
  assert.equal(row.ambiguous, true);
  assert.equal(row.suggestions.length, 0);
  const before = fs.readFileSync(file);
  const bookId = get("SELECT id FROM books WHERE title = 'Same Title'").id;
  const result = await applyManualImport({ path: file, bookId });
  assert.equal(result.moved, false);
  assert.equal(fs.readFileSync(file).equals(before), true);
});
