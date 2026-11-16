// Quality profiles: which formats a book may be downloaded in, the point at
// which it is good enough to stop looking, and whether it may be replaced later.
//
// A profile is only in force when one is assigned to the book or its author.
// Otherwise the global preferred/cutoff formats in settings still decide, so an
// untouched install behaves exactly as it did before profiles existed.
import { all, get, run, now, getSettings } from './db.js';

export const FALLBACK_FORMATS = 'epub,mobi,azw3,pdf';

export const splitFormats = (value) => String(value || '')
  .split(',').map((format) => format.trim().toLowerCase()).filter(Boolean);

const shape = (row) => {
  if (!row) return null;
  let details = {};
  try { details = row.details ? JSON.parse(row.details) : {}; } catch { details = {}; }
  return {
    ...row,
    formats: splitFormats(row.formats),
    upgrade_allowed: !!row.upgrade_allowed,
    is_default: !!row.is_default,
    details,
  };
};

export function listProfiles() {
  return all('SELECT * FROM quality_profiles ORDER BY is_default DESC, name COLLATE NOCASE').map(shape);
}

export function findProfile(id) {
  const number = Number(id);
  if (!Number.isInteger(number) || number <= 0) return null;
  return shape(get('SELECT * FROM quality_profiles WHERE id = ?', number));
}

export function defaultProfile() {
  return shape(get('SELECT * FROM quality_profiles WHERE is_default = 1 ORDER BY id LIMIT 1'))
    || shape(get('SELECT * FROM quality_profiles ORDER BY id LIMIT 1'));
}

const AUDIO_FORMATS = new Set(['mp3', 'm4b', 'm4a', 'flac', 'ogg', 'opus']);

/** True when a profile lists at least one format of this shelf. */
export function profileFitsMedia(profile, mediaType = 'ebook') {
  const formats = profile?.formats || [];
  const audio = formats.some((format) => AUDIO_FORMATS.has(format));
  return mediaType === 'audiobook' ? audio : formats.some((format) => !AUDIO_FORMATS.has(format));
}

/** The default profile for one shelf. Ebook stays the install-wide default. */
export function profileForMedia(mediaType = 'ebook') {
  const wanted = mediaType === 'audiobook' ? 'audiobook' : 'ebook';
  return shape(get(
    'SELECT * FROM quality_profiles WHERE media_type = ? ORDER BY is_default DESC, id LIMIT 1',
    wanted
  )) || (wanted === 'ebook' ? defaultProfile() : null);
}

/**
 * The profile in force for a book. A profile set on the book itself always wins.
 * An author profile is used only when it lists formats for this shelf, so an
 * ebook profile does not hide every audiobook of that author.
 */
export function profileFor({ book = null, author = null } = {}) {
  const media = book?.media_type === 'audiobook' ? 'audiobook' : 'ebook';
  const own = findProfile(book?.quality_profile_id);
  if (own) return own;
  const inherited = findProfile(author?.quality_profile_id);
  if (inherited && profileFitsMedia(inherited, media)) return inherited;
  return profileForMedia(media) || inherited || defaultProfile();
}

/** Ordered format list, falling back to the global settings when there is none. */
export function profileFormats(profile, settings = getSettings()) {
  const list = profile?.formats?.length ? profile.formats : splitFormats(settings.preferredFormat);
  return list.length ? list : splitFormats(FALLBACK_FORMATS);
}

/** 0 is the best format; anything unknown ranks after the whole list. */
export function profileRank(format, profile, settings = getSettings()) {
  const order = profileFormats(profile, settings);
  const index = order.indexOf(String(format || '').toLowerCase());
  return index === -1 ? order.length + 1 : index;
}

export function profileAllows(format, profile, settings = getSettings()) {
  const order = profileFormats(profile, settings);
  return order.includes(String(format || '').toLowerCase());
}

export function cutoffFormatOf(profile, settings = getSettings()) {
  return String(profile?.cutoff || settings.cutoffFormat || 'epub').toLowerCase();
}

export function cutoffRankOf(profile, settings = getSettings()) {
  return profileRank(cutoffFormatOf(profile, settings), profile, settings);
}

/**
 * True when a file in `currentFormat` may still be replaced. A profile can also
 * forbid upgrades outright, which is what keeps a chosen EPUB from being swapped
 * for an AZW3 by a later search.
 */
export function wantsUpgrade(currentFormat, profile, settings = getSettings()) {
  if (!currentFormat) return true;
  if (profile && profile.upgrade_allowed === false) return false;
  return profileRank(currentFormat, profile, settings) > cutoffRankOf(profile, settings);
}

const fail = (status, message) => Object.assign(new Error(message), { status });

export function createProfile({ name, formats = FALLBACK_FORMATS, cutoff = 'epub', upgradeAllowed = true, isDefault = false }) {
  const clean = String(name || '').trim();
  if (!clean) throw fail(400, 'Give the profile a name');
  const list = splitFormats(formats);
  if (!list.length) throw fail(400, 'A profile needs at least one format');

  if (isDefault) run('UPDATE quality_profiles SET is_default = 0');
  const info = run(
    'INSERT INTO quality_profiles(name, formats, cutoff, upgrade_allowed, is_default, created_at) VALUES(?,?,?,?,?,?)',
    clean, list.join(','), splitFormats(cutoff)[0] || list[0], upgradeAllowed ? 1 : 0, isDefault ? 1 : 0, now()
  );
  return findProfile(Number(info.lastInsertRowid));
}

export function updateProfile(id, patch = {}) {
  const profile = findProfile(id);
  if (!profile) throw fail(404, 'Quality profile not found');

  const formats = patch.formats === undefined ? profile.formats : splitFormats(patch.formats);
  if (!formats.length) throw fail(400, 'A profile needs at least one format');
  const cutoff = patch.cutoff === undefined ? profile.cutoff : splitFormats(patch.cutoff)[0] || formats[0];
  const isDefault = patch.isDefault === undefined ? profile.is_default : !!patch.isDefault;
  if (isDefault) run('UPDATE quality_profiles SET is_default = 0');

  const details = patch.details === undefined ? JSON.stringify(profile.details || {}) : JSON.stringify(patch.details);
  run('UPDATE quality_profiles SET name = ?, formats = ?, cutoff = ?, upgrade_allowed = ?, is_default = ?, details = ? WHERE id = ?',
    String(patch.name ?? profile.name).trim() || profile.name,
    formats.join(','),
    cutoff,
    (patch.upgradeAllowed === undefined ? profile.upgrade_allowed : !!patch.upgradeAllowed) ? 1 : 0,
    isDefault ? 1 : 0,
    details,
    profile.id);
  return findProfile(profile.id);
}

/**
 * Removing a profile never removes books: everything pointing at it is released
 * back to the default, which is what the person would have chosen by hand.
 */
export function deleteProfile(id) {
  const profile = findProfile(id);
  if (!profile) throw fail(404, 'Quality profile not found');
  if (listProfiles().length === 1) throw fail(400, 'Keep at least one quality profile');

  run('UPDATE books SET quality_profile_id = NULL WHERE quality_profile_id = ?', profile.id);
  run('UPDATE authors SET quality_profile_id = NULL WHERE quality_profile_id = ?', profile.id);
  run('DELETE FROM quality_profiles WHERE id = ?', profile.id);
  if (profile.is_default) {
    const next = get('SELECT id FROM quality_profiles ORDER BY id LIMIT 1');
    if (next) run('UPDATE quality_profiles SET is_default = 1 WHERE id = ?', next.id);
  }
  return { ok: true };
}
