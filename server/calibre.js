// Optional Calibre connection. Off until a URL or a calibredb library is saved.
// A failure here never blocks an import; the book is already on the shelf.
import { spawn } from 'node:child_process';
import { getSettings } from './db.js';

export function calibreConfig(settings = getSettings()) {
  return {
    enabled: settings.calibreEnabled === 'true',
    url: String(settings.calibreUrl || '').replace(/\/$/, ''),
    username: settings.calibreUser || '',
    password: settings.calibrePassword || '',
    library: settings.calibreLibrary || '',
  };
}

async function contentServer(config, path, { method = 'GET', timeout = 8000 } = {}) {
  const headers = { Accept: 'application/json' };
  if (config.username) {
    headers.Authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;
  }
  const res = await fetch(`${config.url}${path}`, { method, headers, signal: AbortSignal.timeout(timeout) });
  return res;
}

/** Asks the Content Server or checks that the calibredb library path is set. */
export async function testCalibre(settings = getSettings()) {
  const config = calibreConfig(settings);
  if (!config.enabled) return { ok: false, message: 'Calibre is turned off' };
  if (config.url) {
    try {
      const res = await contentServer(config, '/ajax/library');
      if (!res.ok) return { ok: false, message: `Calibre Content Server answered ${res.status}` };
      return { ok: true, message: 'Calibre Content Server answered' };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }
  if (config.library) return { ok: true, message: `calibredb will use ${config.library}` };
  return { ok: false, message: 'Set a Content Server URL or a calibredb library path' };
}

function calibredb(config, args) {
  return new Promise((resolve) => {
    const child = spawn('calibredb', args, { timeout: 20000 });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ ok: false, message: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, message: stderr.trim() || (code === 0 ? 'updated' : `calibredb exited ${code}`) }));
  });
}

/**
 * Tells Calibre about a book that just landed. Does nothing when Calibre is
 * off. Errors are returned, not thrown.
 */
export async function pushToCalibre(book, { settings = getSettings(), filePath = '' } = {}) {
  const config = calibreConfig(settings);
  if (!config.enabled) return { ok: false, skipped: true, message: 'Calibre is turned off' };
  const fields = {
    title: book.title || '',
    authors: book.author_name || '',
    series: book.series || '',
    series_index: book.series_index || '',
    tags: book.tags || '',
    isbn: book.isbn || '',
    comments: book.overview || '',
  };
  if (config.library && filePath) {
    return calibredb(config, ['add', '--library-path', config.library, '--title', fields.title, '--authors', fields.authors, filePath]);
  }
  if (!config.url) return { ok: false, skipped: true, message: 'Calibre has no URL' };
  try {
    const res = await contentServer(config, '/cdb/cmd/add', { method: 'POST' });
    if (!res.ok) return { ok: false, message: `Calibre answered ${res.status}` };
    return { ok: true, message: 'sent to Calibre', fields };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}
