// What a restart must not lose: a download, the write-ahead log, and the answer
// to "is this storage actually storage?".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-durability-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const db = await import('../server/db.js');
const { getClientImpl } = await import('../server/clients.js');
const { persistenceReport } = await import('../server/persistence.js');

const builtin = getClientImpl('builtin');
const downloads = db.paths.downloads;

test('a finished file is imported after a restart', async () => {
  const file = path.join(downloads, 'finished.epub');
  fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(file, 'epub bytes');

  // No in-memory transfer: this is the state a restarted server is in.
  const result = await builtin.poll({ id: 1, download_path: file });
  assert.equal(result.complete, true);
  assert.equal(result.progress, 100);
  assert.equal(result.sourcePath, file);
});

test('a download interrupted by a restart is failed, not waited on forever', async () => {
  const missing = path.join(downloads, 'interrupted.epub');
  const result = await builtin.poll({ id: 2, download_path: missing });
  assert.equal(result.failed, true);
  assert.equal(result.retrySoon, true, 'a restart should not cost the book its retry window');
  assert.match(result.error, /interrupted by a restart/);
});

test('a half-written .part file is removed, never imported', async () => {
  const target = path.join(downloads, 'half.epub');
  const part = `${target}.part`;
  fs.writeFileSync(part, 'half a book');

  const result = await builtin.poll({ id: 3, download_path: target });
  assert.equal(result.failed, true);
  assert.equal(fs.existsSync(part), false, 'the partial file must be cleaned up');
  assert.equal(fs.existsSync(target), false, 'a partial file must never look complete');
});

test('a queue row with no path at all still resolves instead of hanging', async () => {
  const result = await builtin.poll({ id: 4, download_path: null });
  assert.equal(result.failed, true);
});

test('shutdown can checkpoint the write-ahead log', () => {
  db.run(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    'checkpointProbe', 'yes'
  );
  assert.equal(db.checkpointDatabase(), true);
  assert.equal(db.get("SELECT value FROM settings WHERE key = 'checkpointProbe'").value, 'yes');
});

test('the storage report names each folder and whether it is writable', () => {
  const report = persistenceReport();
  assert.equal(report.folders.length, 3);
  const byName = Object.fromEntries(report.folders.map((entry) => [entry.name, entry]));
  assert.deepEqual(Object.keys(byName).sort(), ['data', 'downloads', 'library']);
  for (const entry of report.folders) {
    assert.equal(entry.exists, true, `${entry.name} should exist`);
    assert.equal(entry.writable, true, `${entry.name} should be writable`);
    assert.equal(typeof entry.mounted, 'boolean');
  }
  // Health is unauthenticated, so the report must not leak absolute paths.
  assert.equal(JSON.stringify(report).includes(dir), false);
});
