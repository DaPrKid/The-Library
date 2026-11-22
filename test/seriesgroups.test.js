import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupSeries, isCollectedVolume, seriesPositionLabel, volumeTitle } from '../web/src/lib/seriesGroups.js';
import { bookDetailPanels } from '../web/src/lib/bookPanels.js';

const book = (title, series, seriesIndex, extra = {}) => ({
  title, series, series_index: seriesIndex, release_date: '1954-01-01', ...extra,
});

test('a collected omnibus stays one volume and is not split into three', () => {
  const grouped = groupSeries([
    book('The Fellowship of the Ring', 'The Lord of the Rings', '1'),
    book('The Two Towers', 'The Lord of the Rings', '2'),
    book('The Return of the King', 'The Lord of the Rings', '3'),
    book('The Lord of the Rings', 'The Lord of the Rings', '1-3'),
    book('The Hobbit', '', ''),
    book('A Middle English vocabulary', '', ''),
  ]);
  assert.equal(grouped.series.length, 1);
  assert.deepEqual(grouped.series[0].books.map((item) => item.title), [
    'The Fellowship of the Ring',
    'The Two Towers',
    'The Return of the King',
  ]);
  assert.deepEqual(grouped.ungrouped.map((item) => item.title), [
    'The Hobbit',
    'A Middle English vocabulary',
  ]);
  assert.equal(seriesPositionLabel('1-3'), 'Collected 1–3');
  assert.equal(seriesPositionLabel(''), 'Order unknown');
  assert.equal(seriesPositionLabel('2'), '#2');
});

test('a missing series number is labeled unknown and sorts after known volumes', () => {
  const grouped = groupSeries([
    book('Later', 'Middle-earth', ''),
    book('First', 'Middle-earth', '1'),
  ]);
  assert.equal(grouped.series[0].books[0].title, 'First');
  assert.equal(seriesPositionLabel(grouped.series[0].books[1].series_index), 'Order unknown');
});

test('series lists keep single volumes and drop collected editions', () => {
  const grouped = groupSeries([
    book('The Book of Lost Tales [1/2]', 'The History of Middle-earth', '1'),
    book('The Book of Lost Tales [2/2]', 'The History of Middle-earth', '2'),
    book('The Lays of Beleriand', 'The History of Middle-earth', '3'),
    book('The Complete History of Middle-earth', 'The History of Middle-earth', '1-13'),
    book('The history of Middle-Earth III', 'The History of Middle-earth', '10-12'),
    book('The History of the Lord of the Rings', 'The History of Middle-earth', '6-9'),
    book('The Lord of the Rings', 'The Lord of the Rings', '1-3'),
  ]);
  assert.deepEqual(grouped.series[0].books.map((item) => volumeTitle(item.title)), [
    'The Book of Lost Tales',
    'The Book of Lost Tales',
    'The Lays of Beleriand',
  ]);
  assert.equal(isCollectedVolume(book('Partial', 'The History of Middle-earth', '6-9')), true);
  assert.equal(volumeTitle('The Book of Lost Tales [1/2]'), 'The Book of Lost Tales');
  assert.equal(volumeTitle('The Book of Lost Tales (2/2)'), 'The Book of Lost Tales');
});

test('file information is omitted until a file exists, and settings stay', () => {
  const wanted = bookDetailPanels({ title: 'The Lord of the Rings', file: null, files: [] });
  assert.equal(wanted.showFiles, false);
  assert.equal(wanted.showSettings, true);
  assert.equal(wanted.showEditions, true);

  const owned = bookDetailPanels({
    files: [{ id: 4, format: 'epub', size: 100, path: '/books/The Lord of the Rings.epub' }],
  });
  assert.equal(owned.showFiles, true);
  assert.equal(owned.files[0].format, 'epub');
});
