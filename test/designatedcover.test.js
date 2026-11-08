import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const LOTR = [
  'During his travels across Middle-earth, the hobbit Bilbo Baggins had found the Ring.',
  '',
  '---',
  '',
  '**Contains**',
  '',
  '- [The Fellowship of the Ring](https://openlibrary.org/works/OL14933414W/The_Fellowship_of_the_Ring)',
].join('\n');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/works/OL27448W.json') {
    res.end(JSON.stringify({
      title: 'The Lord of the Rings',
      description: { value: LOTR },
      covers: [14625765, 11658206],
      cover_edition: { key: '/books/OL3404981M' },
      series: [{ series: { key: '/series/OL330052L' }, position: '1-3' }],
    }));
    return;
  }
  if (url.pathname === '/books/OL3404981M.json') {
    res.end(JSON.stringify({
      title: 'The Lord of the Rings',
      covers: [8314542],
      publishers: ['Houghton Mifflin'],
      publish_date: '2005',
      number_of_pages: 1178,
      isbn_13: ['9780618640157'],
      languages: [{ key: '/languages/eng' }],
      edition_name: '50th anniversary 1 vol. ed.',
    }));
    return;
  }
  if (url.pathname === '/works/OL27513W.json') {
    res.end(JSON.stringify({
      title: 'The Fellowship of the Ring',
      description: 'The first volume.',
      covers: [14627060],
      series: [{ series: { key: '/series/OL330052L' }, position: '1' }],
    }));
    return;
  }
  if (url.pathname === '/series/OL330052L.json') {
    res.end(JSON.stringify({ name: 'The Lord of the Rings' }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});

server.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
process.env.OPEN_LIBRARY_URL = `http://127.0.0.1:${server.address().port}`;
const { getWorkDetails } = await import('../server/metadata.js');

test('the Lord of the Rings uses its designated edition jacket, not the binding photo', async () => {
  const info = await getWorkDetails('OL27448W');
  assert.equal(info.coverUrl, 'https://covers.openlibrary.org/b/id/8314542-L.jpg');
  assert.doesNotMatch(info.coverUrl, /14625765/);
  assert.equal(info.publisher, 'Houghton Mifflin');
  assert.equal(info.isbn, '9780618640157');
  assert.equal(info.series, 'The Lord of the Rings');
  assert.equal(info.seriesIndex, '1-3');
  assert.match(info.overview, /Bilbo Baggins had found the Ring/);
  assert.doesNotMatch(info.overview, /openlibrary|Contains|Fellowship/);
});

test('a volume with no designated edition is not given the first uploaded scan', async () => {
  const info = await getWorkDetails('OL27513W');
  assert.equal(info.coverUrl, '');
  assert.equal(info.seriesIndex, '1');
  assert.equal(info.title, 'The Fellowship of the Ring');
});

after(() => server.close());