import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const syncGid = path.resolve('docker/sync-gid.sh');
const healthcheck = path.resolve('docker/healthcheck.sh');
const entrypoint = path.resolve('docker/entrypoint.sh');

function passwdFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-passwd-'));
  const file = path.join(dir, 'passwd');
  fs.writeFileSync(file, contents);
  return file;
}

test('changing an existing user gid keeps the username', () => {
  // The image default PUID=1000 is Alpine's `node` user. The old sed dropped
  // the username and the container then could not su-exec.
  const file = passwdFile(
    'node:x:1000:1000:Linux User,,,:/home/node:/sbin/nologin\n'
    + 'root:x:0:0:root:/root:/bin/sh\n'
  );
  execFileSync('sh', [syncGid, 'node', '100', file]);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines[0], 'node:x:1000:100:Linux User,,,:/home/node:/sbin/nologin');
  assert.equal(lines[1], 'root:x:0:0:root:/root:/bin/sh');
});

test('a non-numeric gid is refused', () => {
  const file = passwdFile('node:x:1000:1000:Linux User,,,:/home/node:/sbin/nologin\n');
  assert.throws(() => execFileSync('sh', [syncGid, 'node', '1000;id', file], { stdio: 'pipe' }));
  assert.match(fs.readFileSync(file, 'utf8'), /^node:x:1000:1000:/);
});

test('the entrypoint rejects a PUID that is not a number', () => {
  assert.throws(
    () => execFileSync('sh', [entrypoint, 'true'], {
      env: { ...process.env, PUID: '1000;id', PGID: '100' },
      stdio: 'pipe',
    })
  );
});

test('without root the entrypoint still runs the command', () => {
  const output = execFileSync('sh', [entrypoint, process.execPath, '-e', 'console.log("ran")'], {
    env: { ...process.env, PUID: '1000', PGID: '1000' },
    encoding: 'utf8',
  });
  assert.match(output, /not running as root/);
  assert.match(output, /ran/);
});

test('the healthcheck accepts a live /api/health', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    // Must be async: a synchronous child would block the server that has to answer it.
    await execFileAsync('sh', [healthcheck], {
      env: { ...process.env, PORT: String(port) },
    });
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
