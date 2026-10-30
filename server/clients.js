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

export const clientTypes = {
  builtin: { label: 'Built-in Downloader', impl: builtin },
  qbittorrent: { label: 'qBittorrent', impl: qbittorrent },
  sabnzbd: { label: 'SABnzbd', impl: sabnzbd },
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
  return { ok: false, message: 'Unknown client type' };
}
