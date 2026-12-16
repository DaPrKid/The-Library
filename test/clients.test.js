import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-clients-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const { clientTypes, clientProtocols, testClient } = await import('../server/clients.js');
const { pickClient } = await import('../server/grab.js');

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

// ---------------- NZBGet ----------------
let nzbGroups = [{ NZBID: 7, FileSizeMB: 10, RemainingSizeMB: 2.5, Status: 'DOWNLOADING' }];
let nzbHistory = [];
const nzbAuth = [];
const nzbCommands = [];

const nzbServer = await listen(async (req, res) => {
  nzbAuth.push(req.headers.authorization);
  const { method, params } = JSON.parse(await readBody(req));
  nzbCommands.push(method);
  const send = (result) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ version: '1.1', result }));
  };
  if (method === 'appendurl') return send(7);
  if (method === 'listgroups') return send(nzbGroups);
  if (method === 'history') return send(nzbHistory);
  if (method === 'version') return send({ version: '21.1' });
  if (method === 'editqueue') return send(true);
  res.statusCode = 500;
  return res.end('{}');
});

test('NZBGet adds by URL and reads progress from the queue', async () => {
  const client = { id: 1, type: 'nzbget', host: '127.0.0.1', port: nzbServer.port, username: 'nzbget', password: 'tegbzn6789', category: 'books' };

  const added = await clientTypes.nzbget.impl.add({ download_url: 'http://indexer.test/book.nzb', id: 1 }, client);
  assert.equal(added.downloadId, '7');
  assert.match(nzbAuth[0], /^Basic /, 'NZBGet authenticates with basic auth');

  const progress = await clientTypes.nzbget.impl.poll({ download_id: '7' }, client);
  assert.equal(progress.progress, 75);
  assert.equal(progress.complete, undefined);

  nzbGroups = [];
  nzbHistory = [{ NZBID: 7, Status: 'SUCCESS/ALL', FinalDir: '/downloads/books/The Long Earth' }];
  const done = await clientTypes.nzbget.impl.poll({ download_id: '7' }, client);
  assert.equal(done.complete, true);
  assert.equal(done.sourcePath, '/downloads/books/The Long Earth');

  nzbHistory = [{ NZBID: 7, Status: 'FAILURE/UNPACK', Health: 0 }];
  const failed = await clientTypes.nzbget.impl.poll({ download_id: '7' }, client);
  assert.equal(failed.failed, true);
  assert.match(failed.error, /FAILURE\/UNPACK/);

  const tested = await testClient(client);
  assert.equal(tested.ok, true);
  assert.equal(tested.message, 'Connected to NZBGet 21.1');
});

// ---------------- Transmission ----------------
let transmissionTorrents = [{ name: 'The Long Earth.epub', percentDone: 0.4, status: 4, downloadDir: '/downloads/books', isFinished: false, error: 0 }];
const transmissionCalls = [];

const transmissionServer = await listen(async (req, res) => {
  const body = JSON.parse(await readBody(req));
  transmissionCalls.push(body.method);
  if (req.headers['x-transmission-session-id'] !== 'session-1') {
    res.writeHead(409, { 'X-Transmission-Session-Id': 'session-1' });
    return res.end('conflict');
  }
  const send = (args) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result: 'success', arguments: args }));
  };
  if (body.method === 'session-get') return send({ version: '4.0.5' });
  if (body.method === 'torrent-add') return send({ 'torrent-added': { hashString: 'abc123' } });
  if (body.method === 'torrent-get') return send({ torrents: transmissionTorrents });
  if (body.method === 'torrent-remove') return send({});
  res.statusCode = 500;
  return res.end('{}');
});

test('Transmission handles the session handshake and reports the finished path', async () => {
  const client = { id: 2, type: 'transmission', host: '127.0.0.1', port: transmissionServer.port, username: 'admin', password: 'secret' };

  const added = await clientTypes.transmission.impl.add({ download_url: 'magnet:?xt=urn:btih:abc' }, client);
  assert.equal(added.downloadId, 'abc123');

  const partial = await clientTypes.transmission.impl.poll({ download_id: 'abc123' }, client);
  assert.equal(partial.progress, 40);

  transmissionTorrents = [{ name: 'The Long Earth.epub', percentDone: 1, status: 6, downloadDir: '/downloads/books', isFinished: true, error: 0 }];
  const done = await clientTypes.transmission.impl.poll({ download_id: 'abc123' }, client);
  assert.equal(done.complete, true);
  assert.equal(done.sourcePath, path.join('/downloads/books', 'The Long Earth.epub'));

  const tested = await testClient(client);
  assert.equal(tested.ok, true);
  assert.match(tested.message, /Transmission 4\.0\.5/);
  // The 409 is answered once and the retry succeeds; nothing loops.
  assert.ok(transmissionCalls.includes('torrent-add'));
});

// ---------------- Deluge ----------------
let delugeStatus = { progress: 100, state: 'Seeding', download_location: '/downloads/books', name: 'The Long Earth' };
const delugeCalls = [];

const delugeServer = await listen(async (req, res) => {
  const { method } = JSON.parse(await readBody(req));
  delugeCalls.push(method);
  const send = (result, cookie) => {
    res.setHeader('content-type', 'application/json');
    if (cookie) res.setHeader('set-cookie', cookie);
    res.end(JSON.stringify({ result, error: null, id: 1 }));
  };
  if (method === 'auth.login') return send(true, '_session_id=abc; Path=/');
  if (method === 'core.add_torrent_url') return send('hash1');
  if (method === 'core.get_torrent_status') return send(delugeStatus);
  if (method === 'core.get_config') return send({});
  if (method === 'core.remove_torrent') return send(null);
  res.statusCode = 500;
  return res.end('{}');
});

test('Deluge logs in, adds a magnet and reports a finished download', async () => {
  const client = { id: 3, type: 'deluge', host: '127.0.0.1', port: delugeServer.port, password: 'deluge' };

  const added = await clientTypes.deluge.impl.add({ download_url: 'magnet:?xt=urn:btih:def' }, client);
  assert.equal(added.downloadId, 'hash1');

  const done = await clientTypes.deluge.impl.poll({ download_id: 'hash1' }, client);
  assert.equal(done.complete, true);
  assert.equal(done.sourcePath, path.join('/downloads/books', 'The Long Earth'));
  assert.ok(delugeCalls.includes('auth.login'), 'the web UI needs a session before core calls');

  const tested = await testClient(client);
  assert.equal(tested.ok, true);
});

// ---------------- qBittorrent ----------------
let qbtTorrents = [{ hash: 'oldhash', name: 'Old Book', progress: 1, state: 'uploading', content_path: '/downloads/old/Old Book.epub', save_path: '/downloads/old', added_on: 1000 }];
const qbtServer = await listen(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/v2/auth/login') {
    res.setHeader('set-cookie', 'SID=abc; Path=/');
    return res.end('Ok.');
  }
  if (url.pathname === '/api/v2/torrents/info') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(qbtTorrents));
  }
  res.statusCode = 404;
  return res.end('{}');
});

test('a pending qBittorrent download waits for its own torrent instead of an old one', async () => {
  const client = { id: 4, type: 'qbittorrent', host: '127.0.0.1', port: qbtServer.port, username: 'admin', password: 'secret', category: 'shelfarr' };
  const item = { download_id: 'pending', added_at: new Date().toISOString(), guid: 'https://example.test/t/1', title: 'Fierce Conversations' };

  const waiting = await clientTypes.qbittorrent.impl.poll(item, client);
  assert.equal(waiting.complete, undefined, 'the old complete torrent is not taken');
  assert.match(waiting.message, /Not visible/);

  qbtTorrents.push({ hash: 'newhash', name: 'Susan Scott - Fierce Conversations', progress: 1, state: 'uploading', content_path: '/downloads/Fierce', save_path: '/downloads', added_on: Math.floor(Date.now() / 1000) });
  const done = await clientTypes.qbittorrent.impl.poll(item, client);
  assert.equal(done.complete, true);
  assert.equal(done.downloadId, 'newhash');
  assert.equal(done.sourcePath, '/downloads/Fierce');
});

test('a release only goes to a client that speaks its protocol', () => {
  assert.deepEqual(clientProtocols.usenet, ['nzbget', 'sabnzbd']);
  assert.ok(clientProtocols.torrent.includes('transmission'));
  assert.equal(clientTypes.builtin.protocol, 'direct');

  // Nothing is configured in this database, so both protocols must say so plainly
  // rather than silently queueing an NZB into a torrent client.
  assert.throws(() => pickClient(null, 'usenet'), /No usenet download client/);
  assert.throws(() => pickClient(null, 'torrent'), /No torrent download client/);
});

test.after(async () => {
  await nzbServer.close();
  await transmissionServer.close();
  await delugeServer.close();
  await qbtServer.close();
});
