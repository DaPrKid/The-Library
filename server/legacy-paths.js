// Containers used to store /books, /audiobooks and /downloads. When this
// process was given real library paths and those directories exist, point the
// saved settings at them. Nothing on disk is moved.
import fs from 'node:fs';
import path from 'node:path';
import { all, getSettings, setSettings, run } from './db.js';

const LEGACY = new Set(['/books', '/audiobooks', '/downloads']);

const same = (left, right) => path.resolve(String(left || '')) === path.resolve(String(right || ''));

export function migrateLegacyPaths({
  exists = fs.existsSync,
  library = process.env.LIBRARY_PATH || '',
  audiobooks = process.env.AUDIOBOOKS_PATH || '',
  downloads = process.env.DOWNLOADS_PATH || '',
} = {}) {
  const notes = [];
  const retarget = (from, to, label) => {
    if (!from || !to || !LEGACY.has(path.resolve(from)) || !exists(to) || same(from, to)) return;
    const next = path.resolve(to);
    run('UPDATE root_folders SET path = ? WHERE path = ?', next, from);
    notes.push(`${label} ${from} is now ${next}`);
    return next;
  };

  const settings = getSettings();
  const ebook = retarget(settings.rootFolder, library, 'Ebook root');
  if (ebook) setSettings({ rootFolder: ebook });

  for (const row of all('SELECT id, path, media_type FROM root_folders')) {
    const target = row.media_type === 'audiobook' ? audiobooks : library;
    const label = row.media_type === 'audiobook' ? 'Audiobook root' : 'Ebook root';
    const next = retarget(row.path, target, label);
    if (next && row.media_type !== 'audiobook') setSettings({ rootFolder: next });
  }

  if (LEGACY.has(path.resolve(settings.downloadsFolder || '')) && downloads && exists(downloads) && !same(settings.downloadsFolder, downloads)) {
    const next = path.resolve(downloads);
    setSettings({ downloadsFolder: next });
    notes.push(`Downloads folder ${settings.downloadsFolder} is now ${next}`);
  }

  if (notes.length && getSettings().pathNoticeSeen !== 'true') {
    setSettings({
      pathNotice: `Shelf paths now follow this container: ${notes.join('; ')}. Files were left where they are.`,
    });
  }
  return notes;
}
