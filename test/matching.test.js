import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchConfidence } from '../server/matching.js';

const hit = { titleOk: true, authorOk: true };
const titleOnly = { titleOk: true, authorOk: false };

test('strict blocks a series conflict and a missing author', () => {
  assert.equal(matchConfidence('strict', hit), 0.92);
  assert.equal(matchConfidence('strict', hit, { seriesConflict: true }), 0);
  assert.equal(matchConfidence('strict', titleOnly), 0);
});

test('balanced keeps a title and author, and loose keeps a messy title', () => {
  assert.equal(matchConfidence('balanced', hit, { seriesConflict: true }), 0.9);
  assert.equal(matchConfidence('balanced', titleOnly, { seriesConflict: true }), 0);
  assert.equal(matchConfidence('loose', titleOnly, { seriesConflict: true }), 0.7);
});

test('filename fallback can be turned off after embedded tags miss', async () => {
  const { proposeMatch } = await import('../server/propose.js');
  const search = async () => [{ foreignId: 'OL1W', title: 'Beautiful Chains', authorName: 'Anna Zaires', authorKey: 'OL1A', coverUrl: '' }];
  const editions = async () => [];
  const blocked = await proposeMatch(
    { title: 'Beautiful Chains', author: 'Anna Zaires', source: 'filename', embeddedTried: true },
    { search, editions, mode: 'balanced', filenameFallback: false },
  );
  assert.equal(blocked, null);
  const accepted = await proposeMatch(
    { title: 'Beautiful Chains', author: 'Anna Zaires', source: 'epub' },
    { search, editions, mode: 'balanced', filenameFallback: true, seriesConflict: true },
  );
  assert.equal(accepted?.title, 'Beautiful Chains');
  assert.equal(accepted.high, true);
});
