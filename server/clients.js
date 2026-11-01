// Download clients: built-in HTTP downloader, qBittorrent and SABnzbd.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { paths, getSettings } from './db.js';

const TIMEOUT = Number(process.env.CLIENT_TIMEOUT || 15000);

/** In-memory transfer state for the built-in downloader, keyed by queue id. */
const transfers = new Map();

const extFromUrl = (url = '', fallback = 'epub') => {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.(epub|mobi|azw3|pdf|cbz|zip|txt)$/i);
    return m ? m[1].toLowerCase() : fallback;
  } catch {
    return fallback;
  }
};

async function safeFetch(url, options = {}, timeout = TIMEOUT) {
  const res = await fetch(url, {
    ...options,
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    redirect: 'follow',
    headers: { 'User-Agent': 'Shelfarr/1.0', ...(options.headers || {}) },
  });
  return res;
}

// ---------------- built-in downloader ----------------
const builtin = {
  async add(item) {
    const dir = getSettings().downloadsFolder || paths.downloads;
    await fsp.mkdir(dir, { recursive: true });
    const format = item.format || extFromUrl(item.download_url);
    const fileName = `${item.id}-${(item.guid || 'release').replace(/[^a-z0-9]+/gi, '-').slice(0, 60)}.${format}`;
    const filePath = path.join(dir, fileName);

    const res = await safeFetch(item.download_url, {}, 0);
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || item.size || 0);

    const state = { bytes: 0, total, filePath, done: false, error: null, startedAt: Date.now() };
    transfers.set(item.id, state);

    const fileStream = fs.createWriteStream(filePath);
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => { state.bytes += chunk.length; });
    pipeline(body, fileStream)
      .then(() => { state.done = true; })
      .catch((err) => { state.error = err.message; });

    return { downloadId: `builtin-${item.id}` };
  },

  async poll(item) {
    const state = transfers.get(item.id);
    if (!state) {
      if (item.download_path && fs.existsSync(item.download_path)) {
        return { progress: 100, complete: true, sourcePath: item.download_path };
      }
      return { progress: 0, message: 'Waiting for download' };
    }
    if (state.error) return { progress: 0, failed: true, error: state.error };
    if (state.done) {
      const size = fs.statSync(state.filePath).size;
      return { progress: 100, complete: true, sourcePath: state.filePath, size };
    }
    const progress = state.total > 0 ? Math.min(99, Math.round((state.bytes / state.total) * 100)) : 50;
    return { progress, message: state.total ? `${state.bytes} / ${state.total} bytes` : `${state.bytes} bytes` };
  },

  async remove(item) {
    const state = transfers.get(item.id);
    if (state) {
      transfers.delete(item.id);
      await fsp.rm(state.filePath, { force: true });
    }
    if (item.download_path) await fsp.rm(item.download_path, { force: true });
  },
};

// ---------------- qBittorrent ----------------
function qbtBase(client) {
  const scheme = client.host?.startsWith('http') ? '' : 'http://';
  const base = client.url_base || '';
  return `${scheme}${client.host}:${client.port || 8080}${base ? '/' + base.replace(/^\/|\/$/g, '') : ''}`;
}

async function qbtLogin(client) {
  const res = await safeFetch(`${qbtBase(client)}/api/v2/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: client.username || '', password: client.password || '' }).toString(),
  });
  const cookie = res.headers.getSetCookie?.().map((c) => c.split(';')[0]).join('; ') || '';
  const text = await res.text();
  if (/Fails/i.test(text)) throw new Error('qBittorrent rejected the credentials');
  return cookie;
}

const qbittorrent = {
  async add(item, client) {
    const cookie = await qbtLogin(client);
    const res = await safeFetch(`${qbtBase(client)}/api/v2/torrents/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({
        urls: item.download_url,
        category: client.category || 'shelfarr',
        paused: 'false',
      }).toString(),
    });
    if (!res.ok) throw new Error(`qBittorrent add failed: HTTP ${res.status}`);
    return { downloadId: 'pending' };
  },

  async poll(item, client) {
    const cookie = await qbtLogin(client);
    const res = await safeFetch(`${qbtBase(client)}/api/v2/torrents/info?category=${encodeURIComponent(client.category || 'shelfarr')}`, {
      headers: { Cookie: cookie },
    });
    if (!res.ok) throw new Error(`qBittorrent poll failed: HTTP ${res.status}`);
    const torrents = await res.json();
    const match = item.download_id && item.download_id !== 'pending'
      ? torrents.find((t) => t.hash === item.download_id)
      : torrents.find((t) => (t.name || '').includes(item.guid || item.title)) || torrents[0];

    if (!match) return { progress: 0, message: 'Not visible in qBittorrent yet' };
    if (['error', 'missingFiles'].includes(match.state)) return { progress: 0, failed: true, error: `qBittorrent state: ${match.state}` };
    if (match.progress >= 1) {
      return { progress: 100, complete: true, sourcePath: match.content_path || match.save_path, downloadId: match.hash };
    }
    return { progress: Math.round(match.progress * 100), downloadId: match.hash, message: `downloading ${Math.round(match.progress * 100)}%` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    const cookie = await qbtLogin(client);
    await safeFetch(`${qbtBase(client)}/api/v2/torrents/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: new URLSearchParams({ hashes: item.download_id, deleteFiles: 'true' }).toString(),
    }).catch(() => {});
  },
};

// ---------------- SABnzbd ----------------
function sabUrl(client, params) {
  const scheme = client.host?.startsWith('http') ? '' : 'http://';
  const base = client.url_base ? `/${client.url_base.replace(/^\/|\/$/g, '')}` : '';
  const query = new URLSearchParams({ mode: 'json', output: 'json', apikey: client.password || client.username || '', ...params });
  return `${scheme}${client.host}:${client.port || 8080}${base}/api?${query.toString()}`;
}

const sabnzbd = {
  async add(item, client) {
    const res = await safeFetch(sabUrl(client, {
      mode: 'addurl',
      name: item.download_url,
      nzbname: (item.guid || item.title).replace(/[^a-z0-9]+/gi, '_').slice(0, 80),
      cat: client.category || 'shelfarr',
    }));
    const data = await res.json();
    if (!data.status) throw new Error('SABnzbd did not accept the download');
    return { downloadId: data.nzo_ids?.[0] || 'pending' };
  },

  async poll(item, client) {
    const nzo = item.download_id && item.download_id !== 'pending' ? item.download_id : null;
    const queueRes = await safeFetch(sabUrl(client, { mode: 'queue' }));
    const jobs = (await queueRes.json())?.queue?.slots || [];
    const job = nzo ? jobs.find((j) => j.nzo_id === nzo) : jobs[0];
    if (job) return { progress: Math.round(Number(job.percentage) || 0), message: `${job.status} ${job.percentage}%` };

    const histRes = await safeFetch(sabUrl(client, { mode: 'history' }));
    const slots = (await histRes.json())?.history?.slots || [];
    const done = nzo ? slots.find((s) => s.nzo_id === nzo) : slots[0];
    if (!done) return { progress: 0, message: 'Waiting in SABnzbd' };
    if (done.status === 'Completed') {
      const folder = done.storage || '';
      return { progress: 100, complete: true, sourcePath: folder };
    }
    return { progress: 0, failed: true, error: `SABnzbd status: ${done.status}` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    await safeFetch(sabUrl(client, { mode: 'queue', name: 'delete', del_files: '1', value: item.download_id })).catch(() => {});
  },
};

// ---------------- shared helpers ----------------
function hostBase(client, defaultPort) {
  const scheme = client.host?.startsWith('http') ? '' : 'http://';
  const base = client.url_base ? `/${String(client.url_base).replace(/^\/|\/$/g, '')}` : '';
  return `${scheme}${client.host}:${client.port || defaultPort}${base}`;
}

const basicAuth = (client) =>
  `Basic ${Buffer.from(`${client.username || ''}:${client.password || ''}`).toString('base64')}`;

const sessionKey = (client) => String(client.id ?? client.client_id ?? `${client.host}:${client.port}`);

// ---------------- NZBGet ----------------
async function nzbgetCall(client, method, params = []) {
  const res = await safeFetch(`${hostBase(client, 6789)}/jsonrpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: basicAuth(client) },
    body: JSON.stringify({ version: '1.1', method, params }),
  });
  if (res.status === 401) throw new Error('NZBGet rejected the username or password');
  if (!res.ok) throw new Error(`NZBGet returned HTTP ${res.status}`);
  const data = await res.json();
  if (data?.error) throw new Error(`NZBGet: ${data.error.message || 'request failed'}`);
  return data?.result;
}

const nzbget = {
  async add(item, client) {
    // appendurl is the add-by-URL call; append() expects the NZB itself.
    const id = await nzbgetCall(client, 'appendurl', [
      '', item.download_url, client.category || 'shelfarr', 0, false, false, '', 0, 'score', [],
    ]);
    if (!id || Number(id) <= 0) throw new Error('NZBGet did not accept the download');
    return { downloadId: String(id) };
  },

  async poll(item, client) {
    const id = Number(item.download_id);
    const groups = await nzbgetCall(client, 'listgroups');
    const group = Array.isArray(groups) ? groups.find((entry) => Number(entry.NZBID) === id) : null;

    if (group) {
      const size = Number(group.FileSizeMB) || 0;
      const left = Number(group.RemainingSizeMB) || 0;
      const progress = size > 0 ? Math.min(99, Math.round(((size - left) / size) * 100)) : 50;
      return { progress, downloadId: String(id), message: `${group.Status || 'downloading'} ${progress}%` };
    }

    const history = await nzbgetCall(client, 'history', [false]);
    const done = Array.isArray(history) ? history.find((entry) => Number(entry.NZBID) === id) : null;
    if (!done) return { progress: 0, message: 'Waiting in NZBGet' };

    const status = String(done.Status || '');
    if (/^SUCCESS/i.test(status)) {
      const sourcePath = done.FinalDir || done.DestDir || '';
      if (!sourcePath) return { progress: 100, failed: true, error: 'NZBGet finished but reported no folder' };
      return { progress: 100, complete: true, sourcePath };
    }
    if (/^(FAILURE|DELETED|WARNING)/i.test(status)) {
      return { progress: 0, failed: true, error: `NZBGet status: ${status}${done.Health ? ` (${done.Health})` : ''}` };
    }
    return { progress: 0, message: `NZBGet status: ${status}` };
  },

  async remove(item, client) {
    const id = Number(item.download_id);
    if (!Number.isFinite(id) || id <= 0) return;
    await nzbgetCall(client, 'editqueue', ['GroupDelete', '', [id]]).catch(() => {});
    await nzbgetCall(client, 'editqueue', ['HistoryDelete', '', [id]]).catch(() => {});
  },
};

// ---------------- Transmission ----------------
// Transmission hands out a session id with a 409 and expects it back, so it is
// remembered per client and refreshed once when it goes stale.
const transmissionSessions = new Map();

async function transmissionCall(client, method, args = {}) {
  const url = `${hostBase(client, 9091)}/transmission/rpc`;
  const headers = { 'Content-Type': 'application/json' };
  if (client.username) headers.Authorization = basicAuth(client);

  const send = () => safeFetch(url, {
    method: 'POST',
    headers: { ...headers, 'X-Transmission-Session-Id': transmissionSessions.get(sessionKey(client)) || '' },
    body: JSON.stringify({ method, arguments: args }),
  });

  let res = await send();
  if (res.status === 409) {
    transmissionSessions.set(sessionKey(client), res.headers.get('x-transmission-session-id') || '');
    res = await send();
  }
  if (res.status === 401) throw new Error('Transmission rejected the username or password');
  if (!res.ok) throw new Error(`Transmission returned HTTP ${res.status}`);

  const data = await res.json();
  if (data.result !== 'success') throw new Error(`Transmission: ${data.result || 'request failed'}`);
  return data.arguments || {};
}

const transmission = {
  async add(item, client) {
    const result = await transmissionCall(client, 'torrent-add', { filename: item.download_url });
    const torrent = result['torrent-added'] || result['torrent-duplicate'];
    if (!torrent?.hashString) throw new Error('Transmission did not accept the download');
    return { downloadId: torrent.hashString };
  },

  async poll(item, client) {
    const data = await transmissionCall(client, 'torrent-get', {
      ids: item.download_id ? [item.download_id] : undefined,
      fields: ['name', 'percentDone', 'status', 'downloadDir', 'isFinished', 'error', 'errorString'],
    });
    const torrent = (data.torrents || [])[0];
    if (!torrent) return { progress: 0, message: 'Not visible in Transmission yet' };

    if (Number(torrent.error)) {
      return { progress: 0, failed: true, error: `Transmission: ${torrent.errorString || `error ${torrent.error}`}` };
    }
    if (torrent.isFinished || Number(torrent.percentDone) >= 1) {
      const sourcePath = torrent.downloadDir && torrent.name
        ? path.join(torrent.downloadDir, torrent.name)
        : torrent.downloadDir;
      return { progress: 100, complete: true, sourcePath };
    }
    const progress = Math.round((Number(torrent.percentDone) || 0) * 100);
    return { progress: Math.min(99, progress), message: `downloading ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id) return;
    await transmissionCall(client, 'torrent-remove', { ids: [item.download_id], 'delete-local-data': true }).catch(() => {});
  },
};

// ---------------- Deluge ----------------
const delugeSessions = new Map();
let delugeRequest = 0;

async function delugeCall(client, method, params = []) {
  const key = sessionKey(client);
  const res = await safeFetch(`${hostBase(client, 8112)}/json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(delugeSessions.get(key) ? { Cookie: delugeSessions.get(key) } : {}),
    },
    body: JSON.stringify({ method, params, id: ++delugeRequest }),
  });
  if (res.status === 403) throw new Error('Deluge rejected the password');
  if (!res.ok) throw new Error(`Deluge returned HTTP ${res.status}`);

  const cookie = res.headers.getSetCookie?.().map((entry) => entry.split(';')[0]).join('; ');
  if (cookie) delugeSessions.set(key, cookie);

  const data = await res.json();
  if (data?.error) throw new Error(`Deluge: ${data.error.message || 'request failed'}`);
  return data?.result;
}

async function delugeLogin(client) {
  const ok = await delugeCall(client, 'auth.login', [client.password || '']);
  if (!ok) throw new Error('Deluge rejected the password');
}

const deluge = {
  async add(item, client) {
    await delugeLogin(client);
    const id = await delugeCall(client, 'core.add_torrent_url', [item.download_url, {}]);
    if (!id) throw new Error('Deluge did not accept the download');
    return { downloadId: String(id) };
  },

  async poll(item, client) {
    await delugeLogin(client);
    const status = await delugeCall(client, 'core.get_torrent_status', [
      item.download_id, ['progress', 'state', 'download_location', 'save_path', 'name', 'message'],
    ]);
    if (!status || !Object.keys(status).length) return { progress: 0, message: 'Not visible in Deluge yet' };

    const progress = Math.round(Number(status.progress) || 0);
    if (progress >= 100 || /seed|finished/i.test(String(status.state || ''))) {
      const root = status.download_location || status.save_path || '';
      const sourcePath = root && status.name ? path.join(root, status.name) : root;
      return { progress: 100, complete: true, sourcePath };
    }
    return { progress: Math.min(99, progress), message: `${status.state || 'downloading'} ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id) return;
    await delugeLogin(client);
    await delugeCall(client, 'core.remove_torrent', [item.download_id, true]).catch(() => {});
  },
};

export const clientTypes = {
  builtin: { label: 'Built-in Downloader', protocol: 'direct', impl: builtin },
  qbittorrent: { label: 'qBittorrent', protocol: 'torrent', impl: qbittorrent },
  transmission: { label: 'Transmission', protocol: 'torrent', impl: transmission },
  deluge: { label: 'Deluge', protocol: 'torrent', impl: deluge },
  sabnzbd: { label: 'SABnzbd', protocol: 'usenet', impl: sabnzbd },
  nzbget: { label: 'NZBGet', protocol: 'usenet', impl: nzbget },
};

export const clientProtocols = {
  usenet: ['nzbget', 'sabnzbd'],
  torrent: ['qbittorrent', 'transmission', 'deluge'],
  direct: ['builtin'],
};

export function getClientImpl(type) {
  return clientTypes[type]?.impl || null;
}

/** Called when a queue item is removed by the user. */
export async function removeFromClient(item, client) {
  const impl = getClientImpl(client?.type);
  if (!impl) return;
  try { await impl.remove(item, client); } catch { /* best effort */ }
}

export async function testClient(client) {
  const impl = getClientImpl(client.type);
  if (!impl) return { ok: false, message: 'Unknown client type' };
  if (client.type === 'builtin') {
    try {
      const dir = getSettings().downloadsFolder || paths.downloads;
      await fsp.mkdir(dir, { recursive: true });
      return { ok: true, message: `Ready. Downloads are stored in ${dir}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'qbittorrent') {
    try {
      await qbtLogin(client);
      return { ok: true, message: 'Connected to qBittorrent' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'sabnzbd') {
    try {
      const res = await safeFetch(sabUrl(client, { mode: 'version' }));
      const data = await res.json();
      if (!data.version) return { ok: false, message: 'Unexpected response from SABnzbd (check the API key)' };
      return { ok: true, message: `Connected to SABnzbd ${data.version}` };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'nzbget') {
    try {
      const info = await nzbgetCall(client, 'version');
      return { ok: true, message: `Connected to NZBGet ${info?.version || ''}`.trim() };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'transmission') {
    try {
      const info = await transmissionCall(client, 'session-get');
      return { ok: true, message: `Connected to Transmission ${info.version || ''}`.trim() };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'deluge') {
    try {
      await delugeLogin(client);
      await delugeCall(client, 'core.get_config');
      return { ok: true, message: 'Connected to Deluge' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  return { ok: false, message: 'Unknown client type' };
}
