// Notifications: a webhook for everything, email for people who want it, and
// "send to Kindle" for getting a book off the shelf and onto a reader.
import fs from 'node:fs';
import path from 'node:path';
import { get, getSettings, logEvent } from './db.js';
import { sendMail } from './smtp.js';
import { mimeForFormat } from './library.js';

const TIMEOUT = 8000;

async function postWebhook(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Shelfarr' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`Webhook responded ${res.status}`);
}

function mailerFrom(settings) {
  if (!settings.smtpHost) return null;
  return {
    host: settings.smtpHost,
    port: Number(settings.smtpPort) || 587,
    user: settings.smtpUser || '',
    pass: settings.smtpPass || '',
    from: settings.smtpFrom || settings.smtpUser || '',
  };
}

/**
 * Sends one notification to whichever channels are configured. Never throws:
 * a broken webhook must not undo a successful import.
 */
export async function notify(event, { title = '', message = '', bookId = null } = {}) {
  const settings = getSettings();
  const payload = { app: 'Shelfarr', event, title, message, bookId, time: new Date().toISOString() };
  const tasks = [];

  if (settings.notifyWebhook) {
    tasks.push(postWebhook(settings.notifyWebhook, payload).catch((err) => {
      logEvent('notificationFailed', title, `Webhook: ${err.message}`, bookId);
    }));
  }
  const mailer = mailerFrom(settings);
  if (settings.notifyEmail && mailer) {
    tasks.push(sendMail({
      ...mailer,
      to: settings.notifyEmail,
      subject: `Shelfarr: ${title || event}`,
      text: `${message}\n\n${event} · ${payload.time}`,
    }).catch((err) => {
      logEvent('notificationFailed', title, `Email: ${err.message}`, bookId);
    }));
  }

  if (tasks.length) await Promise.all(tasks);
  return { sent: tasks.length, event };
}

/** Emails a book file to the address Amazon gives each Kindle. */
export async function sendBookToKindle(bookId) {
  const settings = getSettings();
  if (!settings.kindleEmail) throw Object.assign(new Error('Set a Kindle email address in Settings → Notifications'), { status: 400 });
  const mailer = mailerFrom(settings);
  if (!mailer) throw Object.assign(new Error('Configure SMTP first — Kindle accepts mail, not webhooks'), { status: 400 });
  if (!settings.smtpFrom && !settings.smtpUser) {
    throw Object.assign(new Error('Set a From address; Amazon only accepts mail from an approved sender'), { status: 400 });
  }

  const row = get(
    `SELECT b.title, a.name AS author_name, f.path, f.format
     FROM books b JOIN authors a ON a.id = b.author_id JOIN book_files f ON f.book_id = b.id
     WHERE b.id = ?`,
    Number(bookId)
  );
  if (!row) throw Object.assign(new Error('Book has no file'), { status: 404 });
  if (!fs.existsSync(row.path)) throw Object.assign(new Error('The file is missing on disk'), { status: 404 });

  const format = String(row.format || path.extname(row.path).slice(1)).toLowerCase();
  if (!['epub', 'pdf'].includes(format)) {
    throw Object.assign(new Error(`Kindle accepts EPUB and PDF; this file is ${format.toUpperCase()}`), { status: 400 });
  }

  await sendMail({
    ...mailer,
    to: settings.kindleEmail,
    subject: row.title,
    text: `${row.title} — ${row.author_name}\nSent from Shelfarr.`,
    attachments: [{
      name: path.basename(row.path),
      mime: mimeForFormat(format),
      data: fs.readFileSync(row.path),
    }],
  });
  logEvent('kindle', row.title, `Emailed ${path.basename(row.path)} to ${settings.kindleEmail}`);
  return { ok: true, to: settings.kindleEmail, file: path.basename(row.path) };
}
