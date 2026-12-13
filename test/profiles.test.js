import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-profiles-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const quality = await import('../server/quality.js');
const roots = await import('../server/roots.js');
const { get, run, now, getSettings } = await import('../server/db.js');

const addAuthor = (name) => Number(run(
  'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
  `test-${name}`, name, name, '', '', 1, '', now()
).lastInsertRowid);

const addBook = (authorId, title, { releaseDate = null, monitored = 1 } = {}) => Number(run(
  'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
  authorId, `book-${title}-${Date.now()}-${Math.random()}`, title, title.toLowerCase(), releaseDate, '', '', monitored, 'wanted', now()
).lastInsertRowid);

test('the seeded profile follows the global format settings', () => {
  const profiles = quality.listProfiles();
  assert.equal(profiles.length, 1);
  assert.deepEqual(profiles[0].formats, ['epub', 'mobi', 'azw3', 'pdf']);
  assert.equal(profiles[0].is_default, true);
  assert.equal(quality.cutoffFormatOf(quality.defaultProfile()), 'epub');
});

test('a book profile beats the author profile and the default', () => {
  const lossless = quality.createProfile({ name: 'Lossless audio', formats: 'flac,mp3', cutoff: 'flac', upgradeAllowed: false });
  const authorProfile = quality.createProfile({ name: 'EBUB only', formats: 'epub' });

  const profile = quality.profileFor({
    book: { quality_profile_id: lossless.id },
    author: { quality_profile_id: authorProfile.id },
  });
  assert.equal(profile.id, lossless.id);
  assert.equal(quality.profileAllows('flac', profile), true);
  assert.equal(quality.profileAllows('mobi', profile), false);
  assert.equal(quality.profileRank('mp3', profile), 1);

  // Upgrades forbidden: a lower-ranked MP3 is never replaced by a FLAC.
  assert.equal(quality.wantsUpgrade('mp3', profile), false);
  assert.equal(quality.wantsUpgrade('', profile), true);
});

test('the default profile still upgrades anything worse than its cutoff', () => {
  const profile = quality.defaultProfile();
  assert.equal(quality.wantsUpgrade('pdf', profile), true);
  assert.equal(quality.wantsUpgrade('mobi', profile), true);
  assert.equal(quality.wantsUpgrade('epub', profile), false);
});

test('a profile in use can be deleted without losing the books on it', () => {
  const authorId = addAuthor('Terry Pratchett');
  const bookId = addBook(authorId, 'The Long Earth');
  const profile = quality.createProfile({ name: 'Temporary', formats: 'epub,pdf' });

  run('UPDATE authors SET quality_profile_id = ? WHERE id = ?', profile.id, authorId);
  run('UPDATE books SET quality_profile_id = ? WHERE id = ?', profile.id, bookId);

  quality.deleteProfile(profile.id);
  assert.equal(get('SELECT quality_profile_id FROM books WHERE id = ?', bookId).quality_profile_id, null);
  assert.equal(get('SELECT quality_profile_id FROM authors WHERE id = ?', authorId).quality_profile_id, null);
  // The default profile is still there, so nothing falls back to nothing.
  assert.ok(quality.defaultProfile());
});

test('the last profile cannot be deleted', () => {
  const all = quality.listProfiles();
  for (const profile of all.slice(1)) quality.deleteProfile(profile.id);
  assert.throws(() => quality.deleteProfile(quality.defaultProfile().id), /at least one/);
});

test('an audiobook root is used for audiobook books only', () => {
  const audio = roots.createRoot({ path: path.join(dir, 'audio'), mediaType: 'audiobook', isDefault: true });
  assert.equal(roots.rootPathFor({ media_type: 'audiobook' }), audio.path);
  assert.equal(roots.rootPathFor({ media_type: 'ebook' }), getSettings().rootFolder);
  assert.equal(roots.rootPathFor({ media_type: 'audiobook', root_folder_id: null }), audio.path);
});

test('monitor policies decide which books are watched', () => {
  const authorId = addAuthor('Iain M. Banks');
  const past = addBook(authorId, 'Consider Phlebas', { releaseDate: '1987-01-01' });
  const future = addBook(authorId, 'A Much Later Book', { releaseDate: '2099-01-01' });
  const owned = addBook(authorId, 'The Player of Games', { releaseDate: '1988-01-01' });
  run('INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)',
    owned, path.join(dir, 'books', 'banks.epub'), 10, 'epub', 'scanned', now());

  roots.applyMonitorPolicy(authorId, 'future');
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', past).monitored, 0);
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', future).monitored, 1);

  roots.applyMonitorPolicy(authorId, 'missing');
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', past).monitored, 1);
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', future).monitored, 1);
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', owned).monitored, 0);

  roots.applyMonitorPolicy(authorId, 'none');
  assert.equal(get('SELECT COUNT(*) AS n FROM books WHERE author_id = ? AND monitored = 1', authorId).n, 0);
});

test('a title only Google Books listed stays unmonitored under every policy', () => {
  const authorId = addAuthor('Lemony Snicket');
  const listed = addBook(authorId, 'The End', { releaseDate: '2006-10-13' });
  // Google-only rows carry a `gb-` id and start unmonitored.
  const googleOnly = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored, status, added_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    authorId, 'gb-google-only-1', 'A Google Only Title', 'a google only title', '2007-01-01', '', '', 0, 'wanted', now()
  ).lastInsertRowid);

  for (const policy of ['all', 'future', 'missing', 'all']) {
    roots.applyMonitorPolicy(authorId, policy);
    assert.equal(get('SELECT monitored FROM books WHERE id = ?', googleOnly).monitored, 0, `policy ${policy}`);
  }
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', listed).monitored, 1);

  // A switch the reader sets by hand stays set: the policy does not undo it.
  run('UPDATE books SET monitored = 1 WHERE id = ?', googleOnly);
  roots.applyMonitorPolicy(authorId, 'all');
  assert.equal(get('SELECT monitored FROM books WHERE id = ?', googleOnly).monitored, 1);
});
