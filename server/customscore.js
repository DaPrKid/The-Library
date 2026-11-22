// Custom formats change which release is grabbed. A matching condition adds the
// score saved on the quality profile. Automatic search refuses a total below
// the profile minimum; a person can still grab that release by hand.
import { all } from './db.js';

export function listCustomFormats() {
  return all('SELECT * FROM custom_formats ORDER BY name COLLATE NOCASE').map((row) => {
    let conditions = [];
    try { conditions = JSON.parse(row.conditions || '[]'); } catch { conditions = []; }
    return { ...row, conditions: Array.isArray(conditions) ? conditions : [] };
  });
}

export function conditionMatches(condition, release = {}) {
  const type = String(condition?.type || '');
  const pattern = String(condition?.pattern || '').trim();
  const title = `${release.title || ''} ${release.category || ''}`;
  const narrator = `${release.narrator || ''} ${title}`;
  if (type === 'narrator') {
    if (!pattern) return /\bnarrat/i.test(narrator);
    return narrator.toLowerCase().includes(pattern.toLowerCase());
  }
  if (type === 'dramatized') {
    return /dramatized|full[-\s]?cast|multi[-\s]?cast/i.test(title);
  }
  if (type === 'regex') {
    if (!pattern) return false;
    try { return new RegExp(pattern, 'i').test(title); } catch { return false; }
  }
  return false;
}

/** Sum of the profile scores for every custom format this release matches. */
export function customFormatScore(release, formats = [], scores = []) {
  let score = 0;
  const matched = [];
  for (const format of formats) {
    const conditions = Array.isArray(format.conditions) ? format.conditions : [];
    if (!conditions.length || !conditions.every((condition) => conditionMatches(condition, release))) continue;
    const weight = scores.find((row) => row?.name === format.name);
    const points = Number(weight?.score);
    score += Number.isFinite(points) ? points : 0;
    matched.push(format.name);
  }
  return { score, matched };
}

export function minimumCustomScore(profile) {
  const min = Number(profile?.details?.minScore);
  return Number.isFinite(min) ? min : 0;
}

/** True when automatic search must leave this release alone. */
export function belowMinimumScore(release, profile) {
  const min = minimumCustomScore(profile);
  if (min <= 0) return false;
  return Number(release?.customFormatScore || 0) < min;
}
