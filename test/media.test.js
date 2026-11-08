import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-media-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { run, get, now } = await import('../server/db.js');
const quality = await import('../server/quality.js');
const roots = await import('../server/roots.js');
const { scanLibrary, findDuplicates } = await import('../server/library.js');

function authorId() {
  return Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, added_at) VALUES(?,?,?,1,?)',
    `OL-${Math.random()}`, 'Terry Pratchett', 'Pratchett, Terry', now()
  ).lastInsertRowid);
}

test('the same work can be an ebook and an audiobook', () => {
  const id = authorId();
  run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,?,?,?)',
    id, 'OL-W1', 'Guards! Guards!', 'guards guards', 'wanted', now(), 'ebook'
  );
  run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,?,?,?)',
    id, 'OL-W1', 'Guards! Guards!', 'guards guards', 'wanted', now(), 'audiobook'
  );
  assert.equal(get('SELECT COUNT(*) AS n FROM books WHERE foreign_id = ?', 'OL-W1').n, 2);
  assert.equal(findDuplicates().length, 0);
});

test('an audiobook does not inherit an ebook profile or an ebook root', () => {
  const ebookProfile = quality.defaultProfile();
  const ebookRoot = roots.listRoots().find((row) => row.media_type === 'ebook');
  const audio = quality.profileFor({
    book: { media_type: 'audiobook' },
    author: { quality_profile_id: ebookProfile.id, root_folder_id: ebookRoot.id },
  });
  assert.equal(audio.media_type, 'audiobook');
  assert.equal(quality.profileAllows('m4b', audio), true);
  assert.equal(quality.profileAllows('epub', audio), false);

  const root = roots.rootFor({
    book: { media_type: 'audiobook' },
    author: { root_folder_id: ebookRoot.id },
  });
  assert.equal(root.media_type, 'audiobook');
  assert.notEqual(root.path, ebookRoot.path);
});

test('a scan files an audio track on the audiobook, not the ebook', async () => {
  const id = authorId();
  const ebook = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,?,?,?)',
    id, 'OL-W2', 'Night Watch', 'night watch', 'wanted', now(), 'ebook'
  ).lastInsertRowid);
  const audioBook = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, added_at, media_type) VALUES(?,?,?,?,1,?,?,?)',
    id, 'OL-W2', 'Night Watch', 'night watch', 'wanted', now(), 'audiobook'
  ).lastInsertRowid);
  const audioRoot = roots.rootFor({ book: { media_type: 'audiobook' } }).path;
  const file = path.join(audioRoot, 'Terry Pratchett', 'Night Watch.mp3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'audio');

  const result = await scanLibrary();
  assert.equal(result.adopted, 1);
  assert.equal(get('SELECT book_id FROM book_files WHERE path = ?', path.resolve(file)).book_id, audioBook);
  assert.equal(get('SELECT COUNT(*) AS n FROM book_files WHERE book_id = ?', ebook).n, 0);
});
