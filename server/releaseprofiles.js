// Release profiles: words a release must contain, words that rule it out, and
// words worth a bonus.
//
// The quality profile already answers "which formats do I accept". This answers
// "is this a release I want at all": the German rip of an English book, a scan
// offered next to a retail edition, a three-part dump. They are separate rules
// on purpose — a release has to satisfy both.
//
// Every enabled profile applies to every search, so one profile saying "no
// scans" cannot be undone by another that does not mention them.
import { all, get, run, now } from './db.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

/** Terms are written one per line or comma separated in the UI. */
export const splitTerms = (value) => {
  const source = Array.isArray(value) ? value.join('\n') : String(value || '');
  return source
    .split(/[\n,]/)
    .map((term) => term.trim())
    .filter(Boolean);
};

const shape = (row) => (row ? {
  ...row,
  required: splitTerms(row.required),
  excluded: splitTerms(row.excluded),
  preferred: splitTerms(row.preferred),
  enabled: !!row.enabled,
} : null);

export function listReleaseProfiles() {
  return all('SELECT * FROM release_profiles ORDER BY name COLLATE NOCASE').map(shape);
}

export function findReleaseProfile(id) {
  const number = Number(id);
  if (!Number.isInteger(number) || number <= 0) return null;
  return shape(get('SELECT * FROM release_profiles WHERE id = ?', number));
}

export function enabledReleaseProfiles() {
  return all('SELECT * FROM release_profiles WHERE enabled = 1 ORDER BY name COLLATE NOCASE').map(shape);
}

/**
 * The profiles that apply to one search. A book's own choice wins over its
 * author's, and an author's wins over the global set; an assigned profile that
 * has been switched off leaves the global rules in force rather than silently
 * letting everything through.
 */
export function releaseProfilesFor({ book = null, author = null } = {}) {
  const assigned = book?.release_profile_id ?? author?.release_profile_id ?? null;
  if (assigned) {
    const profile = findReleaseProfile(assigned);
    if (profile?.enabled) return [profile];
  }
  return enabledReleaseProfiles();
}

/**
 * A preferred term is `retail` (worth 10) or `illustrated:25`; the number lets a
 * term that really matters outrank a cosmetic one.
 */
export function preferredTerms(profile) {
  return (profile?.preferred || []).map((entry) => {
    const match = String(entry).match(/^(.*?)(?::(\d+))?$/);
    const term = (match?.[1] || '').trim();
    const score = Number(match?.[2] || 10);
    return { term, score: Number.isFinite(score) ? score : 10 };
  }).filter((entry) => entry.term);
}

const haystack = (release = {}) => `${release.title || ''} ${release.category || ''}`.toLowerCase();

/** How much a release is worth under every enabled profile, added together. */
export function preferredScore(release, profiles = []) {
  const text = haystack(release);
  let score = 0;
  for (const profile of profiles) {
    for (const { term, score: weight } of preferredTerms(profile)) {
      if (text.includes(term.toLowerCase())) score += weight;
    }
  }
  return score;
}

/**
 * Why a profile rejects a release, or null. Exclusions win over requirements:
 * a release that says "scan" is unwanted even when it also says "retail".
 */
export function releaseProfileReason(release, profiles = []) {
  const text = haystack(release);
  for (const profile of profiles) {
    for (const term of profile.excluded) {
      if (text.includes(term.toLowerCase())) {
        return `Skipped by release profile “${profile.name}” (must not contain “${term}”)`;
      }
    }
  }
  for (const profile of profiles) {
    if (!profile.required.length) continue;
    const hit = profile.required.some((term) => text.includes(term.toLowerCase()));
    if (!hit) {
      return `Release profile “${profile.name}” needs one of: ${profile.required.join(', ')}`;
    }
  }
  return null;
}

export function createReleaseProfile({
  name, required = [], excluded = [], preferred = [], enabled = true,
} = {}) {
  const clean = String(name || '').trim();
  if (!clean) throw fail(400, 'Give the release profile a name');
  try {
    const info = run(
      'INSERT INTO release_profiles(name, required, excluded, preferred, enabled, created_at) VALUES(?,?,?,?,?,?)',
      clean, splitTerms(required).join('\n'), splitTerms(excluded).join('\n'),
      splitTerms(preferred).join('\n'), enabled ? 1 : 0, now()
    );
    return findReleaseProfile(Number(info.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw fail(400, 'A release profile with that name already exists');
    throw err;
  }
}

export function updateReleaseProfile(id, patch = {}) {
  const profile = findReleaseProfile(id);
  if (!profile) throw fail(404, 'Release profile not found');
  const name = String(patch.name ?? profile.name).trim() || profile.name;
  try {
    run(
      'UPDATE release_profiles SET name = ?, required = ?, excluded = ?, preferred = ?, enabled = ? WHERE id = ?',
      name,
      patch.required === undefined ? profile.required.join('\n') : splitTerms(patch.required).join('\n'),
      patch.excluded === undefined ? profile.excluded.join('\n') : splitTerms(patch.excluded).join('\n'),
      patch.preferred === undefined ? profile.preferred.join('\n') : splitTerms(patch.preferred).join('\n'),
      (patch.enabled === undefined ? profile.enabled : !!patch.enabled) ? 1 : 0,
      profile.id
    );
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) throw fail(400, 'A release profile with that name already exists');
    throw err;
  }
  return findReleaseProfile(profile.id);
}

export function deleteReleaseProfile(id) {
  const profile = findReleaseProfile(id);
  if (!profile) throw fail(404, 'Release profile not found');
  run('DELETE FROM release_profiles WHERE id = ?', profile.id);
  return { ok: true };
}
