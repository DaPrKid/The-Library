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
    // Bytes go to `<name>.part` and only become the real file once the stream
    // ends, so an interrupted transfer can never be imported as a whole book.
    const partPath = `${filePath}.part`;

    const res = await safeFetch(item.download_url, {}, 0);
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length') || item.size || 0);

    const state = { bytes: 0, total, filePath, partPath, done: false, error: null, startedAt: Date.now() };
    transfers.set(item.id, state);

    const fileStream = fs.createWriteStream(partPath);
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => { state.bytes += chunk.length; });
    pipeline(body, fileStream)
      .then(async () => {
        await fsp.rename(partPath, filePath);
        state.done = true;
      })
      .catch((err) => {
        state.error = err.message;
        fsp.rm(partPath, { force: true }).catch(() => {});
      });

    // The queue row records where the finished file will be, so a restart can
    // tell the difference between "already downloaded" and "nobody is running".
    return { downloadId: `builtin-${item.id}`, downloadPath: filePath };
  },

  async poll(item) {
    const state = transfers.get(item.id);
    if (!state) {
      // A restart empties this map. The row is all that is left, and waiting for
      // a transfer that no longer exists is how a book sat at "downloading"
      // forever: finish if the file is there, otherwise say it was interrupted.
      if (item.download_path && fs.existsSync(item.download_path)) {
        return { progress: 100, complete: true, sourcePath: item.download_path };
      }
      if (item.download_path) await fsp.rm(`${item.download_path}.part`, { force: true }).catch(() => {});
      return {
        progress: 0,
        failed: true,
        // Nothing was wrong with the release, so it should not sit out the full
        // search cooldown before the book is tried again.
        retrySoon: true,
        error: 'The download was interrupted by a restart — searching for another release',
      };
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
      await fsp.rm(state.partPath, { force: true });
    }
    if (item.download_path) {
      await fsp.rm(item.download_path, { force: true });
      await fsp.rm(`${item.download_path}.part`, { force: true });
    }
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

/**
 * qBittorrent reports only "error". Its tracker list carries the reason a
 * release stopped, such as an unregistered torrent, so the queue row can say
 * what went wrong instead of a bare state name.
 */
async function qbtErrorReason(client, cookie, torrent) {
  const base = torrent.state === 'missingFiles'
    ? 'the files are missing on disk'
    : 'the download stopped with an error';
  // qBittorrent writes the real reason to its log. A file error names the file
  // and the system error, which is what a person needs to fix it.
  try {
    const res = await safeFetch(`${qbtBase(client)}/api/v2/log/main?last_known_id=-1`, { headers: { Cookie: cookie } });
    if (res.ok) {
      const entries = await res.json();
      const name = String(torrent.name || '');
      const hit = (Array.isArray(entries) ? entries : []).reverse()
        .find((entry) => entry?.message && name && entry.message.includes(name));
      if (hit) {
        const reason = /Reason:\s*"([^"]+)"/.exec(hit.message)?.[1] || hit.message;
        return `${base} — ${reason}`.slice(0, 300);
      }
    }
  } catch {
    // The tracker message below is still better than the state alone.
  }
  try {
    const res = await safeFetch(
      `${qbtBase(client)}/api/v2/torrents/trackers?hash=${encodeURIComponent(torrent.hash)}`,
      { headers: { Cookie: cookie } }
    );
    if (!res.ok) return base;
    const trackers = await res.json();
    // Status 2 is a working tracker; anything else with a message is the clue.
    const failing = (Array.isArray(trackers) ? trackers : [])
      .find((entry) => entry?.msg && entry.status !== 2 && !/^working$/i.test(entry.msg));
    return failing?.msg ? `${base} — ${failing.msg}` : base;
  } catch {
    return base;
  }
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
    let match;
    if (item.download_id && item.download_id !== 'pending') {
      match = torrents.find((t) => t.hash === item.download_id);
    } else {
      // A fresh torrent takes a moment to appear. Never fall back to an older
      // torrent in the same category: it is already complete, so its old path
      // would be imported (and fail) instead of waiting for the new download.
      const addedAt = Math.floor(Date.parse(item.added_at || '') / 1000) || 0;
      const names = [item.guid, item.title].filter(Boolean).map(String);
      const byName = (list) => list.find((t) => names.some((text) => (t.name || '').includes(text)));
      if (addedAt) {
        const fresh = (Array.isArray(torrents) ? torrents : [])
          .filter((t) => Number(t.added_on || 0) >= addedAt - 5)
          .sort((a, b) => Number(b.added_on || 0) - Number(a.added_on || 0));
        match = byName(fresh) || fresh[0] || null;
      } else {
        match = byName(torrents) || torrents[0];
      }
    }

    if (!match) return { progress: 0, message: 'Not visible in qBittorrent yet' };
    if (['error', 'missingFiles'].includes(match.state)) {
      return { progress: 0, failed: true, error: `qBittorrent: ${await qbtErrorReason(client, cookie, match)}` };
    }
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

// ---------------- rTorrent ----------------
const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlUnescape = (value) => String(value)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// rTorrent speaks XML-RPC and nothing else. This is a deliberately small parser:
// <value>, <string>, <int>, <double>, <boolean>, <array>/<data>, <struct>/<member>.
function parseXmlNode(xml, pos = 0) {
  const open = /^<([A-Za-z0-9_:.-]+)([^>]*?)(\/?)>/.exec(xml.slice(pos));
  if (!open) return null;
  const node = { name: open[1], children: [], text: '' };
  pos += open[0].length;
  if (open[3] === '/') return { node, pos };

  while (pos < xml.length) {
    const next = xml.indexOf('<', pos);
    if (next === -1) { node.text += xml.slice(pos); break; }
    node.text += xml.slice(pos, next);
    pos = next;
    const close = /^<\/([A-Za-z0-9_:.-]+)>/.exec(xml.slice(pos));
    if (close) {
      pos += close[0].length;
      if (close[1] === node.name) break;
      continue;
    }
    const child = parseXmlNode(xml, pos);
    if (!child) { pos += 1; continue; }
    node.children.push(child.node);
    pos = child.pos;
  }
  return { node, pos };
}

function xmlValue(node) {
  if (!node) return null;
  const value = node.children.filter((child) => child.name !== 'name').pop();
  if (!value) return xmlUnescape(node.text.trim());
  if (value.name === 'array') {
    const data = value.children.find((child) => child.name === 'data');
    return (data?.children || []).filter((child) => child.name === 'value').map(xmlValue);
  }
  if (value.name === 'struct') {
    const out = {};
    for (const member of value.children.filter((child) => child.name === 'member')) {
      const key = member.children.find((child) => child.name === 'name');
      const entry = member.children.find((child) => child.name === 'value');
      out[xmlUnescape(key?.text.trim() || '')] = xmlValue(entry);
    }
    return out;
  }
  if (value.name === 'int' || value.name === 'i4') return Number(value.text.trim());
  if (value.name === 'double') return Number(value.text.trim());
  if (value.name === 'boolean') return value.text.trim() === '1';
  if (value.name === 'nil') return null;
  return xmlUnescape(value.text);
}

async function xmlrpcCall(client, method, params = [], { pathName = '/RPC2', defaultPort = 8080 } = {}) {
  const body = `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${
    params.map((value) => `<param><value><string>${xmlEscape(value)}</string></value></param>`).join('')
  }</params></methodCall>`;
  const headers = { 'Content-Type': 'text/xml' };
  if (client.username || client.password) headers.Authorization = basicAuth(client);
  const res = await safeFetch(`${hostBase(client, defaultPort)}${pathName}`, { method: 'POST', headers, body });
  if (res.status === 401) throw new Error('The client rejected the credentials');
  if (!res.ok) throw new Error(`${method} returned HTTP ${res.status}`);
  const xml = await res.text();
  if (/<fault>/i.test(xml)) {
    const fault = /<name>\s*faultString\s*<\/name>\s*<value>\s*<string>([\s\S]*?)<\/string>/.exec(xml);
    throw new Error(fault ? xmlUnescape(fault[1]) : 'The client rejected the request');
  }
  // Strip the XML declaration and comments: they are not elements, and the
  // parser would otherwise give up on the very first character.
  const cleaned = xml.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '').trim();
  const parsed = parseXmlNode(cleaned);
  const paramsNode = parsed?.node.children.find((child) => child.name === 'params');
  const param = paramsNode?.children.find((child) => child.name === 'param');
  return xmlValue(param?.children.find((child) => child.name === 'value')) ?? xmlValue(paramsNode?.children[0]);
}

const rtorrent = {
  async add(item, client) {
    // load.start('', url) works on 0.9.6 and later; the empty target means "start now".
    await xmlrpcCall(client, 'load.start', ['', item.download_url]);
    return { downloadId: 'pending' };
  },

  async poll(item, client) {
    const rows = await xmlrpcCall(client, 'd.multicall2', [
      '', 'main', 'd.hash=', 'd.name=', 'd.complete=', 'd.directory=', 'd.size_bytes=', 'd.bytes_done=',
    ]);
    const torrents = Array.isArray(rows) ? rows : [];
    const wanted = String(item.download_id || '');
    const match = torrents.find((row) => wanted && wanted !== 'pending' && row[0] === wanted)
      || torrents.find((row) => String(row[1] || '').toLowerCase()
        .includes(String(item.title || '').toLowerCase().slice(0, 25)))
      || (torrents.length === 1 ? torrents[0] : null);
    if (!match) return { progress: 0, message: 'Not visible in rTorrent yet' };

    const [hash, name, complete, directory, size, done] = match;
    const progress = Number(size) > 0 ? Math.min(100, Math.round((Number(done) / Number(size)) * 100)) : 0;
    if (Number(complete) === 1 || progress >= 100) {
      return { progress: 100, complete: true, downloadId: hash, sourcePath: path.join(String(directory || ''), String(name || '')) };
    }
    return { progress, downloadId: hash, message: `downloading ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    await xmlrpcCall(client, 'd.erase', [item.download_id]).catch(() => {});
  },
};

// ---------------- uTorrent ----------------
// The Web UI hands out a token per page load; every call has to carry it.
async function utorrentToken(client) {
  const base = hostBase(client, 8080);
  const headers = {};
  if (client.username || client.password) headers.Authorization = basicAuth(client);
  const res = await safeFetch(`${base}/gui/token.html`, { headers });
  if (res.status === 401) throw new Error('uTorrent rejected the credentials');
  const html = await res.text();
  const match = /id=["']token["'][^>]*>([^<]+)</i.exec(html);
  if (!match) throw new Error('uTorrent returned no token — enable the Web UI and check the credentials');
  return { base, headers, token: match[1].trim() };
}

async function utorrentCall(client, params) {
  const { base, headers, token } = await utorrentToken(client);
  const query = new URLSearchParams({ token, ...params });
  const res = await safeFetch(`${base}/gui/?${query.toString()}`, { headers });
  if (!res.ok) throw new Error(`uTorrent returned HTTP ${res.status}`);
  return res.json();
}

const utorrent = {
  async add(item, client) {
    await utorrentCall(client, { action: 'add-url', s: item.download_url });
    return { downloadId: 'pending' };
  },

  async poll(item, client) {
    const data = await utorrentCall(client, { list: '1' });
    const torrents = Array.isArray(data?.torrents) ? data.torrents : [];
    const wanted = String(item.download_id || '');
    const match = torrents.find((row) => wanted && wanted !== 'pending' && row[0] === wanted)
      || torrents.find((row) => String(row[2] || '').toLowerCase()
        .includes(String(item.title || '').toLowerCase().slice(0, 25)))
      || (torrents.length === 1 ? torrents[0] : null);
    if (!match) return { progress: 0, message: 'Not visible in uTorrent yet' };

    // Torrent rows are positional: 0 hash, 1 status flags, 2 name, 4 per-mille, 26 save path.
    const progress = Math.min(100, Math.round(Number(match[4] || 0) / 10));
    const complete = progress >= 100 || (Number(match[1]) & 16) !== 0;
    if (complete) {
      return { progress: 100, complete: true, downloadId: match[0], sourcePath: path.join(String(match[26] || ''), String(match[2] || '')) };
    }
    return { progress, downloadId: match[0], message: `downloading ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    await utorrentCall(client, { action: 'remove', hash: item.download_id }).catch(() => {});
  },
};

// ---------------- Synology Download Station ----------------
const synologySessions = new Map();

async function synologySession(client) {
  const key = sessionKey(client);
  if (synologySessions.has(key)) return synologySessions.get(key);
  const query = new URLSearchParams({
    api: 'SYNO.API.Auth', version: '6', method: 'login',
    account: client.username || '', passwd: client.password || '',
    session: 'DownloadStation', format: 'sid',
  });
  const res = await safeFetch(`${hostBase(client, 5000)}/webapi/auth.cgi?${query.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!data.success) throw new Error('Download Station rejected the credentials');
  synologySessions.set(key, data.data.sid);
  return data.data.sid;
}

async function synologyCall(client, api, method, params = {}) {
  const sid = await synologySession(client);
  const query = new URLSearchParams({ api, version: '2', method, _sid: sid, ...params });
  const res = await safeFetch(`${hostBase(client, 5000)}/webapi/DownloadStation/task.cgi?${query.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    // An expired sid is the common failure; the next call logs in again.
    synologySessions.delete(sessionKey(client));
    throw new Error(`Download Station ${method} failed (code ${data.error?.code ?? 'unknown'})`);
  }
  return data.data;
}

const downloadstation = {
  async add(item, client) {
    await synologyCall(client, 'SYNO.DownloadStation.Task', 'create', { uri: item.download_url });
    return { downloadId: 'pending' };
  },

  async poll(item, client) {
    const data = await synologyCall(client, 'SYNO.DownloadStation.Task', 'list', { additional: 'detail,transfer' });
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    const wanted = String(item.download_id || '');
    const match = tasks.find((task) => wanted && wanted !== 'pending' && String(task.id) === wanted)
      || tasks.find((task) => String(task.title || '').toLowerCase()
        .includes(String(item.title || '').toLowerCase().slice(0, 25)))
      || (tasks.length === 1 ? tasks[0] : null);
    if (!match) return { progress: 0, message: 'Not visible in Download Station yet' };

    const downloaded = Number(match.additional?.transfer?.size_downloaded || 0);
    const size = Number(match.size || 0);
    const progress = size > 0 ? Math.round((downloaded / size) * 100) : 0;
    if (match.status === 'finished' || match.status === 'seeding') {
      const destination = match.additional?.detail?.destination || '';
      return { progress: 100, complete: true, downloadId: String(match.id), sourcePath: path.join(destination, match.title || '') };
    }
    if (match.status === 'error') {
      return { progress, failed: true, error: match.additional?.detail?.error_detail || 'Download Station reported an error' };
    }
    return { progress: Math.min(99, progress), downloadId: String(match.id), message: `${match.status || 'downloading'} ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    await synologyCall(client, 'SYNO.DownloadStation.Task', 'delete', { id: item.download_id }).catch(() => {});
  },
};

// ---------------- Hadouken ----------------
async function hadoukenCall(client, method, params = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (client.username || client.password) headers.Authorization = basicAuth(client);
  const res = await safeFetch(`${hostBase(client, 7070)}/api`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (res.status === 401) throw new Error('Hadouken rejected the credentials');
  if (!res.ok) throw new Error(`Hadouken returned HTTP ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (data.error) throw new Error(`Hadouken: ${data.error.message || 'request failed'}`);
  return data.result;
}

const hadouken = {
  async add(item, client) {
    const result = await hadoukenCall(client, 'torrent.addUrl', { url: item.download_url });
    return { downloadId: String(result?.infoHash || result?.hash || '') || 'pending' };
  },

  async poll(item, client) {
    const result = await hadoukenCall(client, 'torrent.list', {});
    const torrents = Array.isArray(result) ? result : [];
    const wanted = String(item.download_id || '');
    const match = torrents.find((torrent) => String(torrent.infoHash || torrent.hash || '') === wanted)
      || (torrents.length === 1 ? torrents[0] : null);
    if (!match) return { progress: 0, message: 'Not visible in Hadouken yet' };

    const progress = Math.round(Number(match.progress || 0) * 100);
    if (match.isComplete || progress >= 100) {
      return {
        progress: 100, complete: true, downloadId: match.infoHash || match.hash,
        sourcePath: path.join(String(match.savePath || ''), String(match.name || '')),
      };
    }
    return { progress: Math.min(99, progress), downloadId: match.infoHash || match.hash, message: `downloading ${progress}%` };
  },

  async remove(item, client) {
    if (!item.download_id || item.download_id === 'pending') return;
    await hadoukenCall(client, 'torrent.remove', { infoHash: item.download_id }).catch(() => {});
  },
};

export const clientTypes = {
  builtin: { label: 'Built-in Downloader', protocol: 'direct', impl: builtin },
  qbittorrent: { label: 'qBittorrent', protocol: 'torrent', impl: qbittorrent },
  transmission: { label: 'Transmission', protocol: 'torrent', impl: transmission },
  deluge: { label: 'Deluge', protocol: 'torrent', impl: deluge },
  rtorrent: { label: 'rTorrent', protocol: 'torrent', impl: rtorrent },
  utorrent: { label: 'uTorrent', protocol: 'torrent', impl: utorrent },
  downloadstation: { label: 'Synology Download Station', protocol: 'torrent', impl: downloadstation },
  hadouken: { label: 'Hadouken', protocol: 'torrent', impl: hadouken },
  sabnzbd: { label: 'SABnzbd', protocol: 'usenet', impl: sabnzbd },
  nzbget: { label: 'NZBGet', protocol: 'usenet', impl: nzbget },
};

export const clientProtocols = {
  usenet: ['nzbget', 'sabnzbd'],
  torrent: ['qbittorrent', 'transmission', 'deluge', 'rtorrent', 'utorrent', 'downloadstation', 'hadouken'],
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
  if (client.type === 'rtorrent') {
    try {
      const version = await xmlrpcCall(client, 'system.client_version');
      return { ok: true, message: `Connected to rTorrent ${version ?? ''}`.trim() };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'utorrent') {
    try {
      await utorrentCall(client, { list: '1' });
      return { ok: true, message: 'Connected to uTorrent' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'downloadstation') {
    try {
      await synologyCall(client, 'SYNO.DownloadStation.Info', 'getinfo');
      return { ok: true, message: 'Connected to Download Station' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (client.type === 'hadouken') {
    try {
      await hadoukenCall(client, 'core.getVersion', {});
      return { ok: true, message: 'Connected to Hadouken' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  return { ok: false, message: 'Unknown client type' };
}
