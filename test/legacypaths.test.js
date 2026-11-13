import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-paths-'));
const library = path.join(dir, 'Media', 'Books');
const audiobooks = path.join(dir, 'Media', 'Audiobooks');
const downloads = path.join(dir, 'Entertainment');
fs.mkdirSync(library, { recursive: true });
fs.mkdirSync(audiobooks, { recursive: true });
fs.mkdirSync(downloads, { recursive: true });
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = library;
process.env.AUDIOBOOKS_PATH = audiobooks;
process.env.DOWNLOADS_PATH = downloads;

const { run, get, getSettings } = await import('../server/db.js');
const { migrateLegacyPaths } = await import('../server/legacy-paths.js');

test('legacy container paths are retargeted when the mounted library exists', () => {
  run('UPDATE root_folders SET path = ? WHERE media_type = ?', '/books', 'ebook');
  run('UPDATE root_folders SET path = ? WHERE media_type = ?', '/audiobooks', 'audiobook');
  run("UPDATE settings SET value = '/books' WHERE key = 'rootFolder'");
  run("UPDATE settings SET value = '/downloads' WHERE key = 'downloadsFolder'");
  const notes = migrateLegacyPaths({ library, audiobooks, downloads, exists: fs.existsSync });
  assert.ok(notes.length >= 2);
  assert.equal(get("SELECT path FROM root_folders WHERE media_type = 'ebook'").path, library);
  assert.equal(get("SELECT path FROM root_folders WHERE media_type = 'audiobook'").path, audiobooks);
  assert.equal(getSettings().rootFolder, library);
  assert.equal(getSettings().downloadsFolder, downloads);
  assert.match(getSettings().pathNotice, /left where they are/);
  const again = migrateLegacyPaths({ library, audiobooks, downloads, exists: fs.existsSync });
  assert.equal(again.length, 0);
});
