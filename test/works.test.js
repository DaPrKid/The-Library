import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeWorks, isCollection, languageOf } from '../web/src/lib/works.js';
import { groupSeries } from '../web/src/lib/seriesGroups.js';

const row = (title, series = '', seriesIndex = '', extra = {}) => ({
  id: title, title, series, series_index: seriesIndex, ...extra,
});

test('the same novel from several catalogues is one work, and the translation is an edition', () => {
  const works = dedupeWorks([
    row('Close Liaisons', 'The Krinar Chronicles', '1'),
    row('Close Liaisons (The Krinar Chronicles: Volume 1)'),
    row('Liaisons Intimes [Close Liaisons]', 'Krinar Chroniken', '1'),
    row('Close Obsession : The Krinar Chronicles', 'The Krinar Chronicles', '2'),
    row('Close Obsession (The Krinar Chronicles: Volume 2)'),
    row('Gefährliche Begegnungen (Buch 1 der Krinar Chroniken)', 'Krinar Chroniken', '1'),
    row('Mia & Korum (The Complete Krinar Chronicles Trilogy)', 'The Krinar Chronicles', '1-3'),
  ]);
  const titles = works.map((book) => book.title).sort();
  assert.deepEqual(titles, ['Close Liaisons', 'Close Obsession']);
  const liaisons = works.find((book) => book.title === 'Close Liaisons');
  assert.equal(liaisons.series, 'The Krinar Chronicles');
  assert.equal(liaisons.series_index, '1');
  assert.equal(liaisons.editions.length, 3);
  assert.equal(isCollection(row('Mia & Korum (The Complete Krinar Chronicles Trilogy)', 'The Krinar Chronicles', '1-3')), true);
  assert.equal(languageOf(row('Gefährliche Begegnungen (Buch 1 der Krinar Chroniken)')), 'de');
});

test('the same title at two positions stays two works', () => {
  const works = dedupeWorks([
    row('Dream Walker', 'Bailey Spade Series', '1'),
    row('Dream Walker (Bailey Spade Series: Volume 2)', 'Bailey Spade Series', '2'),
  ]);
  assert.equal(works.length, 2);
  assert.deepEqual(works.map((book) => book.series_index).sort(), ['1', '2']);
});

test('the series tab counts only series present in the deduped list', () => {
  const works = dedupeWorks([
    row('Twist Me (Twist Me #1)'),
    row('Keep Me', 'Twist Me', '2'),
    row('Hold Me - Verbunden', 'Twist Me', '3'),
    row('Twist Me', 'Twist Me', '1-3'),
    row('It'),
  ]);
  const grouped = groupSeries(works);
  assert.equal(grouped.series.length, 1);
  assert.deepEqual(grouped.series[0].books.map((book) => book.series_index), ['1', '2', '3']);
  assert.equal(works.length, grouped.series[0].books.length + grouped.ungrouped.length);
});

test('a metadata profile can keep another language', () => {
  const german = row('Gefährliche Begegnungen', 'Krinar Chroniken', '1', { language: 'de' });
  assert.equal(dedupeWorks([german]).length, 0);
  assert.equal(dedupeWorks([german], { languages: ['de'] }).length, 1);
});
