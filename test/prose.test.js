import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanProse } from '../server/prose.js';

// The shape Open Library actually stores for the one-volume Lord of the Rings:
// a synopsis, then a horizontal rule, then a "Contains" inventory of other works.
const LOTR = [
  'modern heroic quest novel from the ground up, creating not just a world, but a domain, not just a lexicon, but a language, that would spawn countless imitators and lead to the inception of the epic fantasy genre. Today, THE LORD OF THE RINGS is considered "the most influential fantasy novel ever written." (THE ENCYCLOPEDIA OF FANTASY)',
  '',
  'During his travels across Middle-earth, the hobbit Bilbo Baggins had found the Ring. But the simple band of gold was far from ordinary; it was in fact the One Ring - the greatest of the ancient Rings of Power. Sauron, the Dark Lord, had infused it with his own evil magic, and when it was lost, he was forced to flee into hiding.',
  '',
  'Fate has placed the burden in the hands of Frodo Baggins, Bilbo\'s heir...and he is resolved to bear it to its end. Or his own.',
  '',
  '---',
  '',
  '**Contains**',
  '',
  '- [The Fellowship of the Ring](https://openlibrary.org/works/OL14933414W/The_Fellowship_of_the_Ring)',
  '- [The Two Towers](https://openlibrary.org/works/OL27479W/The_Two_Towers)',
  '- [The Return of the King](https://openlibrary.org/works/OL27516W/The_Return_of_the_King)',
  '- [The Lord of the Rings \\[2/2\\]](https://openlibrary.org/works/OL27306128W)',
].join('\n');

const TOLKIEN = [
  'John Ronald Reuel Tolkien (1892-1973) was a major scholar of the English language, specialising in Old and Middle English. Twice Professor of Anglo-Saxon (Old English) at the University of Oxford, he also wrote a number of stories, including most famously The Hobbit (1937) and The Lord of the Rings (1954-1955).',
  '',
  'In 1997 he came top of three British polls, organised respectively by Channel 4 / Waterstone\'s, the Folio Society, and SFX. ([Source][1])',
  '',
  '[1]: http://www.tolkiensociety.org/tolkien/biography.html',
].join('\n');

test('a Lord of the Rings synopsis keeps the story and drops the contains-list', () => {
  const prose = cleanProse(LOTR);
  assert.match(prose, /Bilbo Baggins had found the Ring/);
  assert.match(prose, /Frodo Baggins/);
  assert.match(prose, /most influential fantasy novel ever written/);
  assert.doesNotMatch(prose, /openlibrary\.org/);
  assert.doesNotMatch(prose, /https?:\/\//);
  assert.doesNotMatch(prose, /Contains/);
  assert.doesNotMatch(prose, /Fellowship of the Ring/);
  assert.ok(prose.length > 400, 'the synopsis is not cut down to a snippet');
});

test('an author biography drops the source note and the citation url', () => {
  const prose = cleanProse(TOLKIEN);
  assert.match(prose, /John Ronald Reuel Tolkien \(1892-1973\)/);
  assert.match(prose, /The Hobbit \(1937\)/);
  assert.match(prose, /Channel 4/);
  assert.doesNotMatch(prose, /Source/i);
  assert.doesNotMatch(prose, /tolkiensociety\.org/);
  assert.doesNotMatch(prose, /https?:\/\//);
  assert.doesNotMatch(prose, /\[\d+\]/);
});

test('wiki citations and raw html never survive as markup', () => {
  const prose = cleanProse("He wrote ''The Hobbit''.<ref>ignored</ref> [[1]] <script>alert(1)</script> <b>Oxford</b>.");
  assert.match(prose, /He wrote The Hobbit/);
  assert.match(prose, /Oxford/);
  assert.doesNotMatch(prose, /<script|<b>|\[\[|''/);
  assert.doesNotMatch(prose, /alert/);
});

test('a volume note that it is also contained in another work is dropped', () => {
  const prose = cleanProse('Frodo and Sam went on alone.\n\n---\n\n**Also contained in:**\n\n- [The Lord of the Rings](https://openlibrary.org/works/OL27448W)');
  assert.equal(prose, 'Frodo and Sam went on alone.');
});
