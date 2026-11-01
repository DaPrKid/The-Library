import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-clients-extra-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { clientTypes, testClient } = await import('../server/clients.js');

const listen = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: server.address().port,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
};

const readBody = (req) => new Promise((resolve) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => resolve(body));
});

// ---------------- rTorrent ----------------
const rpcMethods = [];
const rtorrent = await listen(async (req, res) => {
  const body = await readBody(req);
  const method = /<methodName>([^<]+)<\/methodName>/.exec(body)?.[1] || '';
  rpcMethods.push({ method, body });
  res.setHeader('content-type', 'text/xml');

  if (method === 'system.client_version') {
    return res.end(`<?xml version="1.0"?><methodResponse><params><param><value><string>0.9.8</string></value></param></params></methodResponse>`);
  }
  if (method === 'load.start') {
    return res.end(`<?xml version="1.0"?><methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>`);
  }
  if (method === 'd.multicall2') {
    // [[hash, name, complete, directory, size, bytes_done]]
    return res.end(`<?xml version="1.0"?><methodResponse><params><param><value><array><data>
      <value><array><data>
        <value><string>HASH1</string></value>
        <value><string>The Long Earth</string></value>
        <value><i4>1</i4></value>
        <value><string>/downloads/books</string></value>
        <value><i4>1000</i4></value>
        <value><i4>1000</i4></value>
      </data></array></value>
    </data></array></value></param></params></methodResponse>`);
  }
  res.end(`<?xml version="1.0"?><methodResponse><params><param><value><i4>0</i4></value></param></params></methodResponse>`);
});

test('rTorrent is driven over XML-RPC and reports the finished path', async () => {
  const client = { id: 11, type: 'rtorrent', host: '127.0.0.1', port: rtorrent.port, username: '', password: '' };

  const added = await clientTypes.rtorrent.impl.add({ download_url: 'magnet:?xt=urn:btih:abc' }, client);
  assert.equal(added.downloadId, 'pending');
  assert.ok(rpcMethods.some((entry) => entry.method === 'load.start' && entry.body.includes('magnet:?xt=urn:btih:abc')));

  const polled = await clientTypes.rtorrent.impl.poll({ download_id: 'pending', title: 'The Long Earth' }, client);
  assert.equal(polled.complete, true);
  assert.equal(polled.downloadId, 'HASH1');
  assert.equal(polled.sourcePath, path.join('/downloads/books', 'The Long Earth'));

  const tested = await testClient(client);
  assert.equal(tested.ok, true);
  assert.equal(tested.message, 'Connected to rTorrent 0.9.8');
});

// ---------------- uTorrent ----------------
const utorrent = await listen(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/gui/token.html') {
    res.setHeader('content-type', 'text/html');
    return res.end("<html><div id='token' style='display:none;'>TOKEN123</div></html>");
  }
  if (!url.searchParams.get('token')) {
    res.statusCode = 400;
    return res.end('missing token');
  }
  res.setHeader('content-type', 'application/json');
  const row = ['HASH9', 16, 'The Long Earth', 1234, 1000];
  row[26] = '/downloads';
  return res.end(JSON.stringify({ torrents: [row] }));
});

test('uTorrent does the token handshake and maps its torrent row', async () => {
  const client = { id: 12, type: 'utorrent', host: '127.0.0.1', port: utorrent.port, username: 'admin', password: 'secret' };

  assert.equal((await clientTypes.utorrent.impl.add({ download_url: 'magnet:?xt=urn:btih:def' }, client)).downloadId, 'pending');

  const polled = await clientTypes.utorrent.impl.poll({ download_id: 'pending', title: 'The Long Earth' }, client);
  assert.equal(polled.complete, true);
  assert.equal(polled.progress, 100);
  assert.equal(polled.sourcePath, path.join('/downloads', 'The Long Earth'));

  assert.equal((await testClient(client)).ok, true);
});

// ---------------- Download Station ----------------
const synology = await listen(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/webapi/auth.cgi') {
    return res.end(JSON.stringify({ success: true, data: { sid: 'SID1' } }));
  }
  if (url.searchParams.get('_sid') !== 'SID1') {
    return res.end(JSON.stringify({ success: false, error: { code: 119 } }));
  }
  if (url.searchParams.get('method') === 'list') {
    return res.end(JSON.stringify({
      success: true,
      data: {
        tasks: [{
          id: 'dbid_1', title: 'The Long Earth', status: 'finished', size: 1000,
          additional: { transfer: { size_downloaded: 1000 }, detail: { destination: '/downloads' } },
        }],
      },
    }));
  }
  return res.end(JSON.stringify({ success: true, data: {} }));
});

test('Download Station logs in with a sid and reports a finished task', async () => {
  const client = { id: 13, type: 'downloadstation', host: '127.0.0.1', port: synology.port, username: 'me', password: 'pw' };

  assert.equal((await clientTypes.downloadstation.impl.add({ download_url: 'magnet:?xt=urn:btih:ghi' }, client)).downloadId, 'pending');

  const polled = await clientTypes.downloadstation.impl.poll({ download_id: 'pending', title: 'The Long Earth' }, client);
  assert.equal(polled.complete, true);
  assert.equal(polled.sourcePath, path.join('/downloads', 'The Long Earth'));

  assert.equal((await testClient(client)).ok, true);
});

// ---------------- Hadouken ----------------
const hadouken = await listen(async (req, res) => {
  const body = JSON.parse(await readBody(req));
  res.setHeader('content-type', 'application/json');
  if (body.method === 'core.getVersion') return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '2.1' }));
  if (body.method === 'torrent.addUrl') return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { infoHash: 'HASHH' } }));
  if (body.method === 'torrent.list') {
    return res.end(JSON.stringify({
      jsonrpc: '2.0', id: 1,
      result: [{ infoHash: 'HASHH', name: 'The Long Earth', progress: 1, isComplete: true, savePath: '/downloads' }],
    }));
  }
  return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
});

test('Hadouken adds over JSON-RPC and reports completion', async () => {
  const client = { id: 14, type: 'hadouken', host: '127.0.0.1', port: hadouken.port, username: '', password: '' };

  const added = await clientTypes.hadouken.impl.add({ download_url: 'magnet:?xt=urn:btih:jkl' }, client);
  assert.equal(added.downloadId, 'HASHH');

  const polled = await clientTypes.hadouken.impl.poll({ download_id: 'HASHH' }, client);
  assert.equal(polled.complete, true);
  assert.equal(polled.sourcePath, path.join('/downloads', 'The Long Earth'));

  assert.equal((await testClient(client)).ok, true);
});

test.after(async () => {
  await rtorrent.close();
  await utorrent.close();
  await synology.close();
  await hadouken.close();
});
