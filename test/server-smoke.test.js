import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('the server answers /api/health and survives SIGTERM with the database intact', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-smoke-'));
  const data = path.join(root, 'data');
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: data,
      LIBRARY_PATH: path.join(root, 'books'),
      DOWNLOADS_PATH: path.join(root, 'downloads'),
      EMBED_METADATA: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });

  const health = await new Promise((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      if (child.exitCode !== null) {
        reject(new Error(`server exited early (${child.exitCode}): ${logs}`));
        return;
      }
      fetch(`http://127.0.0.1:${port}/api/health`).then(async (res) => {
        resolve({ status: res.status, body: await res.json() });
      }).catch(() => {
        if (Date.now() - started > 8000) reject(new Error(`health never answered: ${logs}`));
        else setTimeout(attempt, 50);
      });
    };
    attempt();
  });

  assert.equal(health.status, 200);
  assert.equal(health.body.persistence.ok, true);
  assert.equal(health.body.persistence.database, 'ok');
  assert.equal(health.body.persistence.data.writable, true);

  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`SIGTERM did not stop the server: ${logs}`)), 8000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  child.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.match(logs, /shutting down/i);

  const dbFile = path.join(data, 'shelfarr.db');
  const wal = `${dbFile}-wal`;
  if (fs.existsSync(wal)) assert.equal(fs.statSync(wal).size, 0);
  const handle = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const verdict = handle.prepare('PRAGMA integrity_check').get();
    assert.equal(String(Object.values(verdict)[0]).toLowerCase(), 'ok');
    assert.equal(handle.prepare("SELECT value FROM settings WHERE key = 'autoSearch'").get().value, 'true');
  } finally {
    handle.close();
  }
});
