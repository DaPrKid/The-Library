import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-health-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { run, now } = await import('../server/db.js');
const { healthIssues, noteClient } = await import('../server/health.js');

test('a missing root, a quarantined indexer and a failed client are listed', () => {
  run("UPDATE root_folders SET path = ? WHERE media_type = 'ebook'", path.join(dir, 'missing-books'));
  run(
    `UPDATE indexers SET quarantined_at = ?, quarantine_reason = ? WHERE id = (
       SELECT id FROM indexers ORDER BY id LIMIT 1)`,
    now(), 'Switched off after 5 failed searches'
  );
  const clientId = Number(run(
    'INSERT INTO clients(name, type, host, port, enabled, added_at) VALUES(?,?,?,?,1,?)',
    'qBit', 'qbittorrent', '127.0.0.1', 8080, now()
  ).lastInsertRowid);
  noteClient(clientId, 'connect ECONNREFUSED');

  const issues = healthIssues();
  assert.ok(issues.some((issue) => issue.source === 'root' && /does not exist/.test(issue.message)));
  assert.ok(issues.some((issue) => issue.source === 'indexer' && /switched off/i.test(issue.message)));
  assert.ok(issues.some((issue) => issue.source === 'client' && /ECONNREFUSED/.test(issue.message)));
});
