// Notification targets beyond the one webhook and the SMTP mail: Gotify, ntfy,
// Discord, Telegram, Slack and Pushover, each a row so several can run at once.
//
// Every send is best effort. A chat server being down must never undo an import.
import { all, get, run, now, logEvent } from './db.js';

const TIMEOUT = 8000;

const post = async (url, body, headers = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Shelfarr', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res;
};

const postForm = async (url, params) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'Shelfarr' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} responded ${res.status}`);
  return res;
};

const trimSlash = (value = '') => String(value).replace(/\/+$/, '');

const summary = (payload) => {
  const text = [payload.title, payload.message].filter(Boolean).join(' — ');
  return text || payload.event;
};

export const notificationTypes = {
  gotify: {
    label: 'Gotify',
    fields: ['url', 'token'],
    hint: 'Server URL and an application token',
    send: (target, payload) => post(`${trimSlash(target.url)}/message?token=${encodeURIComponent(target.token || '')}`, {
      title: payload.title || 'Shelfarr',
      message: summary(payload),
      priority: payload.event === 'downloadFailed' || payload.event === 'indexerDown' ? 8 : 4,
    }),
  },
  ntfy: {
    label: 'ntfy',
    fields: ['url', 'token'],
    hint: 'Server URL plus the topic in the token field, or a full topic URL and no token',
    send: (target, payload) => {
      const topic = target.token ? `/${encodeURIComponent(target.token)}` : '';
      return post(`${trimSlash(target.url)}${topic}`, summary(payload), { 'X-Title': payload.title || 'Shelfarr' });
    },
  },
  discord: {
    label: 'Discord',
    fields: ['url'],
    hint: 'Channel webhook URL',
    send: (target, payload) => post(target.url, {
      content: `**${payload.title || 'Shelfarr'}**\n${payload.message || ''}`.trim(),
    }),
  },
  telegram: {
    label: 'Telegram',
    fields: ['token', 'url'],
    hint: 'Bot token, and the chat id in the URL field',
    send: (target, payload) => post(`https://api.telegram.org/bot${target.token}/sendMessage`, {
      chat_id: target.url,
      text: `*${payload.title || 'Shelfarr'}*\n${payload.message || ''}`,
      parse_mode: 'Markdown',
    }),
  },
  slack: {
    label: 'Slack',
    fields: ['url'],
    hint: 'Incoming webhook URL',
    send: (target, payload) => post(target.url, { text: summary(payload) }),
  },
  pushover: {
    label: 'Pushover',
    fields: ['token', 'url'],
    hint: 'Application token, and the user key in the URL field',
    send: (target, payload) => postForm('https://api.pushover.net/1/messages.json', {
      token: target.token,
      user: target.url,
      title: payload.title || 'Shelfarr',
      message: summary(payload),
    }),
  },
  webhook: {
    label: 'Webhook (JSON)',
    fields: ['url'],
    hint: 'Receives the whole event as JSON',
    send: (target, payload) => post(target.url, payload),
  },
};

const shape = (row) => (row ? { ...row, enabled: !!row.enabled, events: String(row.events || '*') } : null);

export function listTargets() {
  return all('SELECT * FROM notification_targets ORDER BY id').map(shape);
}

export function createTarget({ name, type, url = '', token = '', events = '*', enabled = true }) {
  if (!name) throw Object.assign(new Error('Name is required'), { status: 400 });
  if (!notificationTypes[type]) throw Object.assign(new Error('Unknown notification type'), { status: 400 });
  const info = run(
    'INSERT INTO notification_targets(name, type, url, token, events, enabled, created_at) VALUES(?,?,?,?,?,?,?)',
    String(name).trim(), type, String(url || '').trim(), String(token || '').trim(),
    normaliseEvents(events), enabled ? 1 : 0, now()
  );
  return shape(get('SELECT * FROM notification_targets WHERE id = ?', Number(info.lastInsertRowid)));
}

export function updateTarget(id, patch = {}) {
  const row = shape(get('SELECT * FROM notification_targets WHERE id = ?', Number(id)));
  if (!row) throw Object.assign(new Error('Notification not found'), { status: 404 });
  if (patch.type && !notificationTypes[patch.type]) throw Object.assign(new Error('Unknown notification type'), { status: 400 });
  run('UPDATE notification_targets SET name = ?, type = ?, url = ?, token = ?, events = ?, enabled = ? WHERE id = ?',
    patch.name ?? row.name,
    patch.type ?? row.type,
    patch.url === undefined ? row.url : String(patch.url).trim(),
    patch.token === undefined || patch.token === '********' ? row.token : String(patch.token).trim(),
    patch.events === undefined ? row.events : normaliseEvents(patch.events),
    patch.enabled === undefined ? row.enabled : (patch.enabled ? 1 : 0),
    row.id);
  return shape(get('SELECT * FROM notification_targets WHERE id = ?', row.id));
}

export function deleteTarget(id) {
  const removed = Number(run('DELETE FROM notification_targets WHERE id = ?', Number(id)).changes);
  if (!removed) throw Object.assign(new Error('Notification not found'), { status: 404 });
  return { ok: true };
}

/** `*`, or a comma separated list of event names such as `imported,downloadFailed`. */
const normaliseEvents = (events) => {
  const list = String(events || '*').split(',').map((event) => event.trim()).filter(Boolean);
  return list.length && !list.includes('*') ? [...new Set(list)].join(',') : '*';
};

export function targetWants(target, event) {
  if (!target.enabled) return false;
  if (target.events === '*') return true;
  return String(target.events).split(',').map((value) => value.trim()).includes(event);
}

/** Sends to every target that wants this event. Returns per-target results. */
export async function dispatch(event, payload) {
  const targets = listTargets().filter((target) => targetWants(target, event));
  if (!targets.length) return [];

  const results = await Promise.all(targets.map(async (target) => {
    const type = notificationTypes[target.type];
    if (!type) return { id: target.id, name: target.name, ok: false, error: 'Unknown notification type' };
    try {
      await type.send(target, payload);
      return { id: target.id, name: target.name, ok: true };
    } catch (err) {
      logEvent('notificationFailed', target.name, `${type.label}: ${err.message}`);
      return { id: target.id, name: target.name, ok: false, error: err.message };
    }
  }));
  return results;
}

/** A test message through every enabled target, including muted events. */
export async function testTargets(id = null) {
  const targets = id ? listTargets().filter((target) => target.id === Number(id)) : listTargets().filter((target) => target.enabled);
  if (!targets.length) return { ok: false, message: 'No notification targets configured', results: [] };

  const payload = { app: 'Shelfarr', event: 'test', title: 'Shelfarr test', message: 'Notifications are working.', time: now() };
  const results = [];
  for (const target of targets) {
    const type = notificationTypes[target.type];
    try {
      await type.send(target, payload);
      results.push({ id: target.id, name: target.name, ok: true });
    } catch (err) {
      results.push({ id: target.id, name: target.name, ok: false, error: err.message });
    }
  }
  return { ok: results.every((row) => row.ok), results };
}
