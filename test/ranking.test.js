import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-ranking-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');

const { rankReleases } = await import('../server/indexers.js');
const { belowMinimumScore, customFormatScore } = await import('../server/customscore.js');

const formats = [
  { name: 'Selected Audiobook Narrators', conditions: [{ type: 'narrator', pattern: 'CJ Bloom' }] },
  { name: 'Dramatized / Full-Cast', conditions: [{ type: 'dramatized', pattern: '' }] },
  { name: 'Retail title', conditions: [{ type: 'regex', pattern: '\\bretail\\b' }] },
];
const scores = [
  { name: 'Selected Audiobook Narrators', score: 50 },
  { name: 'Dramatized / Full-Cast', score: -100 },
  { name: 'Retail title', score: 25 },
];

test('custom format conditions add and subtract the profile score', () => {
  const narrated = customFormatScore({ title: 'Beautiful Chains', narrator: 'CJ Bloom' }, formats, scores);
  assert.equal(narrated.score, 50);
  assert.deepEqual(narrated.matched, ['Selected Audiobook Narrators']);

  const cast = customFormatScore({ title: 'Beautiful Chains Full-Cast' }, formats, scores);
  assert.equal(cast.score, -100);

  const retail = customFormatScore({ title: 'Beautiful Chains RETAIL' }, formats, scores);
  assert.equal(retail.score, 25);
});

test('file format still wins unless release priority puts preferences first', () => {
  const releases = [
    { title: 'pdf with a narrator', format: 'pdf', customFormatScore: 100, size: 10 },
    { title: 'plain epub', format: 'epub', customFormatScore: 0, size: 10 },
  ];
  assert.equal(rankReleases([...releases], 'epub,pdf', new Map(), { releasePriority: 'format-first' })[0].format, 'epub');
  assert.equal(rankReleases([...releases], 'epub,pdf', new Map(), { releasePriority: 'preferences-first' })[0].format, 'pdf');
});

test('among one format, the higher custom score is grabbed ahead of a retail guess', () => {
  const ranked = rankReleases([
    { title: 'scan edition', format: 'epub', customFormatScore: 0, size: 10 },
    { title: 'narrated edition', format: 'epub', customFormatScore: 50, size: 10 },
  ], 'epub');
  assert.equal(ranked[0].title, 'narrated edition');
});

test('automatic search rejects a score under the minimum and a manual grab does not use that gate', () => {
  const profile = { details: { minScore: 25 } };
  const weak = { title: 'plain', customFormatScore: 0 };
  const strong = { title: 'narrated', customFormatScore: 50 };
  assert.equal(belowMinimumScore(weak, profile), true);
  assert.equal(belowMinimumScore(strong, profile), false);
  assert.equal(belowMinimumScore(weak, { details: { minScore: 0 } }), false);
  const automatic = [weak, strong].filter((release) => !belowMinimumScore(release, profile));
  assert.deepEqual(automatic.map((release) => release.title), ['narrated']);
});
