import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfarr-releaseprofiles-'));
process.env.DATA_DIR = path.join(dir, 'data');
process.env.LIBRARY_PATH = path.join(dir, 'books');
process.env.DOWNLOADS_PATH = path.join(dir, 'downloads');
process.env.EMBED_METADATA = '0';

const {
  createReleaseProfile, updateReleaseProfile, deleteReleaseProfile, listReleaseProfiles,
  enabledReleaseProfiles, releaseProfileReason, preferredScore, splitTerms,
} = await import('../server/releaseprofiles.js');
const { rankReleases, searchAll } = await import('../server/indexers.js');

test('terms are split on commas and lines, and preferred words carry a score', () => {
  assert.deepEqual(splitTerms(['epub, retail']), ['epub', 'retail']);
  assert.deepEqual(splitTerms('scan\nocr, German'), ['scan', 'ocr', 'German']);

  const profile = createReleaseProfile({
    name: 'No scans',
    required: ['epub, retail'],
    excluded: ['scan', 'ocr\nGerman'],
    preferred: 'retail:25, illustrated',
  });
  assert.deepEqual(profile.required, ['epub', 'retail']);
  assert.deepEqual(profile.excluded, ['scan', 'ocr', 'German']);
  assert.deepEqual(profile.preferred, ['retail:25', 'illustrated']);
  assert.equal(profile.enabled, true);

  // A name is how the profile is referred to in a rejection, so it is unique.
  assert.throws(() => createReleaseProfile({ name: 'No scans' }), /already exists/);
  assert.equal(preferredScore({ title: 'Retail illustrated edition' }, [profile]), 35);
  assert.equal(preferredScore({ title: 'Retail edition' }, [profile]), 25);
});

test('exclusions win, and a required word means at least one must appear', () => {
  const profiles = [createReleaseProfile({
    name: 'English retail',
    required: ['epub', 'retail'],
    excluded: ['german', 'scan'],
  })];

  assert.equal(releaseProfileReason({ title: 'The Long Earth.epub' }, profiles), null);
  assert.match(releaseProfileReason({ title: 'The Long Earth - German.epub' }, profiles), /must not contain “german”/);
  // An exclusion is checked before the requirement, so a scanned German EPUB is
  // reported as a scan rather than as a release that failed the format rule.
  assert.match(releaseProfileReason({ title: 'The Long Earth German scan.epub' }, profiles), /must not contain “german”/);
  assert.match(releaseProfileReason({ title: 'The Long Earth.pdf' }, profiles), /needs one of: epub, retail/);
  // Matching is case-insensitive, because indexers are not consistent.
  assert.equal(releaseProfileReason({ title: 'The Long Earth RETAIL.epub' }, profiles), null);
  assert.equal(releaseProfileReason({ title: 'anything' }, []), null);
});

test('a preferred word lifts a release above the retail/scan guess', () => {
  const ranked = rankReleases([
    { title: 'The Long Earth scan edition', format: 'epub', size: 10 },
    { title: 'The Long Earth retail edition', format: 'epub', size: 10 },
  ], 'epub');
  assert.equal(ranked[0].title, 'The Long Earth retail edition');

  const scored = rankReleases([
    { title: 'The Long Earth scan edition', format: 'epub', size: 10, profileScore: 0 },
    { title: 'The Long Earth draft edition', format: 'epub', size: 10, profileScore: 20 },
  ], 'epub');
  assert.equal(scored[0].profileScore, 20);
});

test('a disabled profile stops applying, and a deleted one disappears', () => {
  const quiet = createReleaseProfile({ name: 'Quiet', excluded: ['quietword'] });
  assert.ok(enabledReleaseProfiles().some((row) => row.id === quiet.id));
  updateReleaseProfile(quiet.id, { enabled: false });
  assert.equal(enabledReleaseProfiles().some((row) => row.id === quiet.id), false);

  deleteReleaseProfile(quiet.id);
  assert.equal(listReleaseProfiles().some((row) => row.id === quiet.id), false);
  assert.throws(() => deleteReleaseProfile(quiet.id), /not found/);
});

test('a search reports the profile that skipped a release', async () => {
  const xml = `<?xml version="1.0"?><rss><channel>
    <item>
      <title>The Long Earth - German.epub</title>
      <guid>wrong-language</guid>
      <enclosure url="http://127.0.0.1:PORT/wrong.nzb" length="2048" type="application/x-nzb" />
    </item>
    <item>
      <title>The Long Earth.epub</title>
      <guid>wanted</guid>
      <enclosure url="http://127.0.0.1:PORT/wanted.nzb" length="2048" type="application/x-nzb" />
    </item>
  </channel></rss>`;

  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/xml');
    res.end(xml.replaceAll('PORT', String(server.address().port)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const indexers = [{
    id: 71, name: 'Books NZB', type: 'newznab', url: `http://127.0.0.1:${server.address().port}`,
    api_key: 'k', categories: '7020', enabled: 1, priority: 10,
  }];

  const { releases, rejections } = await searchAll(indexers, 'The Long Earth', {
    formats: ['epub'],
    releaseProfiles: [createReleaseProfile({ name: 'English only', excluded: ['german'] })],
  });
  assert.equal(releases.length, 1);
  assert.equal(releases[0].guid, 'wanted');
  assert.match(rejections.map((row) => row.reason).join(' '), /release profile “English only”/i);

  await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
});

test('an assigned profile replaces the global set for its author or book', async () => {
  const { releaseProfilesFor } = await import('../server/releaseprofiles.js');
  const { run, now } = await import('../server/db.js');

  const authorProfile = createReleaseProfile({ name: 'Author scoped', excluded: ['aa'] });
  const bookProfile = createReleaseProfile({ name: 'Book scoped', excluded: ['bb'] });
  const authorId = Number(run(
    'INSERT INTO authors(foreign_id, name, sort_name, monitored, release_profile_id, added_at) VALUES(?,?,?,1,?,?)',
    'OL-SCOPED', 'Scoped Author', 'Scoped Author', authorProfile.id, now()
  ).lastInsertRowid);
  const bookId = Number(run(
    'INSERT INTO books(author_id, foreign_id, title, sort_title, monitored, status, release_profile_id, added_at) VALUES(?,?,?,?,1,?,?,?)',
    authorId, 'OL-SCOPED-W', 'Scoped Book', 'scoped book', 'wanted', bookProfile.id, now()
  ).lastInsertRowid);

  const book = { id: bookId, release_profile_id: bookProfile.id, author_id: authorId };
  const author = { id: authorId, release_profile_id: authorProfile.id };

  assert.deepEqual(releaseProfilesFor({ author }).map((row) => row.id), [authorProfile.id]);
  // The book's own choice wins over its author's.
  assert.deepEqual(releaseProfilesFor({ book, author }).map((row) => row.id), [bookProfile.id]);
  // Anything without an assignment still gets every enabled profile.
  assert.ok(releaseProfilesFor({ author: {} }).length >= 3);

  // Switching the assigned profile off leaves the global rules in force, rather
  // than silently letting every release through.
  updateReleaseProfile(bookProfile.id, { enabled: false });
  assert.ok(releaseProfilesFor({ book }).length >= 3);
});
