// Library paths: naming, safety checks and tidying up.
//
// Import, organise and scan all have to agree on how a book is named and which
// folders are safe to touch, so that logic lives here once.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getSettings } from './db.js';

export const BOOK_EXTENSIONS = ['.epub', '.mobi', '.azw3', '.pdf', '.cbz'];

export const hasBookExtension = (file) => BOOK_EXTENSIONS.includes(path.extname(file).toLowerCase());

/** Strips characters that are invalid on Windows/SMB shares and trims trailing dots. */
export const sanitize = (value = '') => String(value)
  .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
  .replace(/\.+$/, '')
  .replace(/\s+/g, ' ')
  .trim();

export function sanitizePathTemplate(template) {
  return String(template)
    .split('/')
    .map((segment) => sanitize(segment))
    .filter(Boolean)
    .join('/');
}

export function buildImportPath(book, author, release = {}) {
  const settings = getSettings();
  const year = (book.release_date || '').slice(0, 4) || 'Unknown Year';
  const format = (release.format || 'epub').toLowerCase();
  const tokens = {
    '{Author}': sanitize(author?.name || 'Unknown Author'),
    '{Title}': sanitize(book.title),
    '{Year}': year,
    '{Format}': format,
  };
  let relative = sanitizePathTemplate(settings.namingTemplate || '{Author}/{Title} ({Year})');
  for (const [token, value] of Object.entries(tokens)) relative = relative.split(token).join(value);
  return path.join(settings.rootFolder, `${relative.replace(/\/{2,}/g, '/')}.${format}`);
}

/** True when `target` stays inside `root` (blocks ../ escapes and sibling folders). */
export function isInside(root, target) {
  const base = path.resolve(root || '/');
  const full = path.resolve(target || '/');
  return full === base || full.startsWith(`${base}${path.sep}`);
}

/** `Title.epub` → `Title (2).epub` when the target is already taken. */
export function availablePath(target, ignore = '') {
  const reserved = ignore ? path.resolve(ignore) : '';
  const ext = path.extname(target);
  const stem = target.slice(0, -ext.length || undefined);
  let candidate = target;
  for (let n = 2; n < 1000; n += 1) {
    if (!fs.existsSync(candidate) || path.resolve(candidate) === reserved) return candidate;
    candidate = `${stem} (${n})${ext}`;
  }
  return candidate;
}

/** Removes folders left empty after a move or delete, never above `root`. */
export async function pruneEmptyDirs(startDir, root) {
  if (!startDir || !root) return;
  let dir = path.resolve(startDir);
  const base = path.resolve(root);
  while (dir !== base && isInside(base, dir)) {
    try {
      const entries = await fsp.readdir(dir);
      if (entries.length) return;
      await fsp.rmdir(dir);
    } catch {
      return;
    }
    dir = path.dirname(dir);
  }
}

/** Format order from the preferred list; unknown formats rank last. */
export function formatRank(format, preferredFormat) {
  const order = String(preferredFormat || '')
    .split(',').map((f) => f.trim().toLowerCase()).filter(Boolean);
  const index = order.indexOf(String(format || '').toLowerCase());
  return index === -1 ? order.length + 1 : index;
}

/** The best (lowest) format rank a book could reach, used for upgrade decisions. */
export function cutoffRank(settings) {
  return formatRank(settings.cutoffFormat || 'epub', settings.preferredFormat);
}
