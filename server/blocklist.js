// Blocklist: releases the user never wants to see grabbed again.
//
// A guid is the only stable identity a release has across indexers and searches,
// so blocking is keyed on it. The list is consulted before every grab and every
// search result list.
import { all, get, run, now, logEvent } from './db.js';

export function listBlocked(limit = 200) {
  return all('SELECT * FROM blocklist ORDER BY created_at DESC LIMIT ?', limit);
}

export function isBlocked(guid) {
  if (!guid) return false;
  return !!get('SELECT id FROM blocklist WHERE guid = ?', String(guid));
}

export function blockRelease({ guid, title, bookId = null, bookTitle = '', reason = 'Blocked by user' }) {
  if (!guid) return null;
  const existing = get('SELECT * FROM blocklist WHERE guid = ?', String(guid));
  if (existing) return existing;
  run(
    'INSERT INTO blocklist(guid, title, book_id, book_title, reason, created_at) VALUES(?,?,?,?,?,?)',
    String(guid), title || '', bookId ?? null, bookTitle || '', reason, now()
  );
  const row = get('SELECT * FROM blocklist WHERE guid = ?', String(guid));
  logEvent('blocklisted', bookTitle || title || 'Release', `Blocked "${title || guid}" — ${reason}`, bookId ?? null);
  return row;
}

export function unblock(id) {
  const row = get('SELECT * FROM blocklist WHERE id = ?', id);
  if (!row) return false;
  run('DELETE FROM blocklist WHERE id = ?', row.id);
  logEvent('unblocked', row.book_title || row.title || 'Release', `Unblocked "${row.title || row.guid}"`, row.book_id ?? null);
  return true;
}

/** Every guid on the list, for filtering a batch of search results. */
export function blockedGuids() {
  return new Set(all('SELECT guid FROM blocklist').map((r) => r.guid));
}
