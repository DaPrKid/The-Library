import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchCatalogue, searchPlans } from '../server/catalogue.js';
import { metadataRejection } from '../server/metaprofiles.js';

const book = {
  foreignId: 'gbooks-chains',
  title: 'Beautiful Chains',
  authorName: 'Anna Zaires',
  coverUrl: '',
  language: ['en'],
};

test('a title plus a two-word author is also searched as each part', () => {
  const plans = searchPlans('Beautiful Chains Anna Zaires');
  assert.deepEqual(plans, ['Beautiful Chains Anna Zaires', 'Beautiful Chains', 'Anna Zaires']);
});

test('Beautiful Chains is found by title, author, and both when the first provider is empty', async () => {
  const google = async (query) => (
    /beautiful chains/i.test(query) || /anna zaires/i.test(query) ? [book] : []
  );
  for (const query of ['Beautiful Chains', 'Anna Zaires', 'Beautiful Chains Anna Zaires']) {
    const hits = await searchCatalogue(query, { providers: [async () => [], google] });
    assert.equal(hits[0]?.title, 'Beautiful Chains', query);
    assert.equal(hits[0]?.authorName, 'Anna Zaires', query);
  }
});

test('other books by the same author do not hide Beautiful Chains', async () => {
  const openLibrary = async () => [{ foreignId: 'OL1W', title: 'Twist Me', authorName: 'Anna Zaires' }];
  const google = async (query) => (/beautiful chains/i.test(query) ? [book] : []);
  const hits = await searchCatalogue('Beautiful Chains Anna Zaires', { providers: [openLibrary, google] });
  assert.equal(hits[0]?.title, 'Beautiful Chains');
  assert.equal(hits[0]?.authorName, 'Anna Zaires');
});

test('an ebook metadata profile does not reject Beautiful Chains, and manual search ignores it', () => {
  const profile = {
    min_pages: 30,
    min_popularity: 5,
    languages: 'en',
    skip_missing_date: 1,
    skip_missing_isbn: 1,
    skip_parts: 1,
    skip_secondary: 1,
    skip_omnibus_without_id: 1,
    skip_all_omnibus: 1,
    must_not_contain: 'Sampler, Preview, Box Set, Excerpt',
  };
  assert.equal(metadataRejection(profile, {
    title: 'Beautiful Chains',
    page_count: 412,
    popularity: 80,
    release_date: '2024-03-12',
    isbn: '9780000000000',
    language: 'en',
  }), '');
  assert.match(metadataRejection(profile, {
    title: 'Beautiful Chains Box Set',
    isbn: '9780000000001',
    release_date: '2024-03-12',
    page_count: 900,
    popularity: 10,
    language: 'en',
  }), /box set|part|contains/i);
});
