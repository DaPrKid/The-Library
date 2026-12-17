// Manual import: choose a file (or folder) sitting in downloads and say exactly
// which book it is. Automatic matching is good at the common case and useless
// for the file whose name is `9780441013593.epub`, which is where this comes in.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { all, get, run, now, getSettings, logEvent } from './db.js';
import {
  buildImportPath, buildAudiobookDir, availablePath, hasBookExtension, isAudioFile, isInside, libraryRoot,
  placeFile, pruneEmptyDirs, sanitize,
} from './paths.js';
import { titleScore, normaliseName } from './queue.js';
import { embedBookMetadata } from './embed.js';
import { notify } from './notify.js';
import { getWorkDetails, getWorkEdition, searchBooks, findAuthorKey, sortName } from './metadata.js';
import { resolveCover } from './covers.js';
import { normTitle, wikidataCatalogue } from './sources.js';

const fail = (status, message) => Object.assign(new Error(message), { status });

// Folders that belong to Shelfarr itself or to a client's bookkeeping.
const SKIP = new Set(['_unmatched', '.shelfarr-extract']);

/** How many files one screen walks, and how many filenames it asks Open Library about. */
const WALK_LIMIT = Math.max(1, Number(process.env.IMPORT_WALK_LIMIT || 200));
const METADATA_LOOKUPS = Math.max(1, Number(process.env.METADATA_LOOKUPS || 12));
const LOOKUP_CONCURRENCY = Math.max(1, Number(process.env.METADATA_CONCURRENCY || 4));

async function walk(root, limit = WALK_LIMIT) {
  const files = [];
  const stack = [root];
  let truncated = false;
  while (stack.length) {
    const dir = stack.shift();
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && hasBookExtension(full)) {
        if (files.length >= limit) { truncated = true; continue; }
        files.push(full);
      }
    }
  }
  return { files, truncated };
}

const NAME_STOPWORDS = /\b(of|the|and|in|a|an|to|for|with|from|at|by|on)\b/i;

const words = (value) => String(value || '').trim().split(/\s+/).filter(Boolean);

/** `Jennifer L Armentrout` and `J.R.R. Tolkien` read as people; titles do not. */
const looksLikeName = (value) => {
  const parts = words(value);
  if (parts.length < 2 || parts.length > 4) return false;
  if (NAME_STOPWORDS.test(value)) return false;
  return parts.every((word) => /^[A-Z][\p{L}.'’-]*$/u.test(word));
};

/**
 * Scene releases use dots and underscores where a person would type spaces and
 * dashes: `jennifer.l.armentrout.-.a.kingdom.of.flesh.and.fire`. Normalising the
 * separators first is what lets the same split rule work for both.
 */
const normaliseSeparators = (value) => String(value || '')
  .replace(/(?:[._]+\s*|\s+)[-–—](?:\s*[._]+|\s+)/g, ' - ')
  .replace(/(?<=\w)\.(?=\w)/g, ' ')
  .replace(/[_]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * All-lowercase scene names carry no capital letters to recognise a person by.
 * The title is the side with a stopword ("a kingdom of…") or the much longer
 * side; the author is the short side that reads like a name.
 */
const looksLikeLooseName = (value) => {
  const parts = words(value);
  return parts.length >= 2 && parts.length <= 4 && !NAME_STOPWORDS.test(value);
};

/** ISBN-10 or ISBN-13 sitting in a filename, which is all some files have. */
export function isbnFromPath(filePath) {
  const base = path.basename(String(filePath || ''), path.extname(String(filePath || '')));
  const compact = base.replace(/[\s-]/g, '');
  const match = /(?:^|\D)((?:97[89]\d{10})|(?:\d{9}[\dXx]))(?:\D|$)/.exec(compact);
  return match ? match[1].toUpperCase() : '';
}

/** Guesses from `Author - Title`, `Title - Author`, `Title (2019)` and the folder. */
export function guessFromPath(filePath, root) {
  const base = path.basename(filePath, path.extname(filePath));
  const folder = path.relative(root, path.dirname(filePath)).split(path.sep).filter(Boolean);
  let title = normaliseSeparators(base);
  let author = '';

  // "The Reformatory by Tananarive Due" is how a person names a file, and the
  // author in it is what makes the upstream lookup find the right book.
  const byline = /^(.+?)\s+by\s+([\p{L}][\p{L}.'’-]*(?:\s+[\p{L}][\p{L}.'’-]*){1,3})$/iu.exec(title);
  if (byline && looksLikeName(byline[2].trim())) {
    title = byline[1].trim();
    author = byline[2].trim();
  }

  // Both `Author - Title` and `Title - Author` are common, so the side that
  // reads like a person's name is taken as the author and the rest as the title.
  // That also handles `Title - Series - Author`, which release groups produce.
  const parts = title.split(/\s+-[-\s]+|\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1 && looksLikeName(parts[parts.length - 1])) {
    author = parts.pop();
    title = parts.join(' - ');
  } else if (parts.length > 1 && looksLikeName(parts[0])) {
    author = parts.shift();
    title = parts.join(' - ');
  } else if (parts.length === 2 && looksLikeLooseName(parts[0]) && !looksLikeLooseName(parts[1])) {
    author = parts[0];
    title = parts[1];
  } else if (parts.length === 2 && looksLikeLooseName(parts[1]) && !looksLikeLooseName(parts[0])) {
    author = parts[1];
    title = parts[0];
  }

  if (!author && folder.length) {
    // `Author/Title (Year)/track.mp3` and `Author - Title/file.epub` both land here.
    author = (folder[0] || '').split(' - ')[0].trim();
    if (folder.length > 1 && normaliseName(folder[folder.length - 1]) !== normaliseName(base)) {
      title = folder[folder.length - 1];
    }
  }

  title = normaliseSeparators(title)
    .replace(/\((?:19|20)\d{2}\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^\d{1,3}\s*[-._]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { title: title || base, author };
}

const sortTitle = (title) => String(title).toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/\s+/g, ' ').trim();

// One lookup per distinct guess, kept for the life of the process: reopening the
// import screen should not re-ask Open Library about the same filenames.
const metadataCache = new Map();

/** Share of the guessed title's words that the candidate title contains. */
const overlapScore = (candidate, wanted) => {
  const wantedWords = normaliseName(wanted).split(' ').filter((word) => word.length >= 3);
  if (!wantedWords.length) return 0;
  const text = normaliseName(candidate);
  return wantedWords.filter((word) => text.includes(word)).length / wantedWords.length;
};

/** Runs `worker` over `items` with a fixed number in flight, keeping the order. */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * What Open Library says this file is. The library can only suggest books it
 * already has, which is useless for a file nobody has added yet, so a guess is
 * searched upstream and the best-fitting works come back as import targets.
 * An ISBN in the filename is asked for by identifier first: it is the only
 * thing a file named `9780441013593.epub` gives away.
 */
const cacheKeyOf = (guess) => `${normaliseName(guess?.title || '')}|${normaliseName(guess?.author || '')}|${String(guess?.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase()}`;

// Study aids carry the real title and author in their own title, so they score
// like the book itself. They are only a match when the query asks for one.
const STUDY_AID = /\b(summary|study guide|companion|analysis|workbook|sparknotes|cliffsnotes|quicklet|book review|key takeaways)\b/i;

/** What is already known about a guess, without asking Open Library again. */
export function cachedLookup(guess) {
  const cached = metadataCache.get(cacheKeyOf(guess));
  return cached || { matches: [], error: null, pending: true };
}

export async function lookupWork(guess, { search = searchBooks } = {}) {
  const title = String(guess?.title || '').trim();
  const isbn = String(guess?.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (!title && !isbn) return { matches: [], error: null };

  const cacheKey = cacheKeyOf(guess);
  if (metadataCache.has(cacheKey)) return metadataCache.get(cacheKey);

  const decorate = (entry, bonus = 0) => ({
    foreignId: entry.foreignId,
    title: entry.title,
    author: entry.authorName,
    authorKey: entry.authorKey,
    year: entry.releaseDate ? String(entry.releaseDate).slice(0, 4) : '',
    coverUrl: entry.coverUrl,
    score: Math.round(overlapScore(entry.title, title) * 10)
      + (guess.author && normaliseName(entry.authorName).includes(normaliseName(guess.author)) ? 5 : 0)
      + bonus,
  });

  const wantsStudyAid = STUDY_AID.test(title);
  const rank = (entries) => entries
    .map((entry) => decorate(entry, isbn ? 10 : 0))
    .filter((match) => match.score >= 6)
    .filter((match) => wantsStudyAid || !STUDY_AID.test(match.title))
    .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    .slice(0, 4);

  let matches = [];
  let error = null;
  try {
    let found = [];
    if (isbn) found = await search(`isbn:${isbn}`);
    if (!found.length) found = await search([title, guess.author].filter(Boolean).join(' '));
    matches = rank(found);
    // A release name cuts a title short ("The Rooster Trapped in the Rept").
    // Open Library treats the fragment as a misspelt word, so ask again with
    // the last word as a prefix: "Rept*".
    const wordsOfTitle = title.split(/\s+/).filter(Boolean);
    if (!matches.length && wordsOfTitle.length > 1) {
      const partial = [...wordsOfTitle.slice(0, -1), `${wordsOfTitle[wordsOfTitle.length - 1]}*`, guess.author]
        .filter(Boolean).join(' ');
      matches = rank(await search(partial));
    }
  } catch (err) {
    error = err.message;
  }

  const result = { matches, error };
  // A failure is not an answer: leaving it uncached lets a retry succeed.
  if (!error) metadataCache.set(cacheKey, result);
  return result;
}

/**
 * A release name often cuts the title short ("… Events 04 - The Miserable Mi"),
 * so the words left do not name the book. The series name and the volume number
 * do. Both must be in the name, and so must the author's name.
 */
export function matchesSeriesVolume(text, book = {}) {
  const hay = normaliseName(text);
  const series = normaliseName(book.series || '');
  const index = Number(String(book.series_index || '').match(/\d+/)?.[0]);
  if (!hay || !series || !index) return false;
  if (!hay.includes(series)) return false;
  const numbers = [...hay.matchAll(/(?<!\d)(\d{1,3})(?!\d)/g)].map((match) => Number(match[1]));
  if (!numbers.includes(index)) return false;
  const authorWords = normaliseName(book.author_name || '').split(' ').filter(Boolean);
  return authorWords.length > 0 && authorWords.every((word) => hay.includes(word));
}

/** True when a guessed author names the same person as a book's author. */
const authorFits = (bookAuthor, guessAuthor) => {
  const wanted = normaliseName(guessAuthor);
  const have = normaliseName(bookAuthor);
  if (!wanted || !have) return false;
  if (have.includes(wanted) || wanted.includes(have)) return true;
  const wordsOfAuthor = wanted.split(' ').filter(Boolean);
  return wordsOfAuthor.length > 0 && wordsOfAuthor.every((word) => have.split(' ').includes(word));
};

/**
 * True when a guessed title fits a book title, even when the release name cut
 * it short: "The Rooster Trapped in the Rept" fits "The Rooster Trapped in the
 * Reptile Room" because "rept" is the start of "reptile".
 */
const titleFitsBook = (bookTitle, guessTitle) => {
  const have = normaliseName(bookTitle).split(' ').filter(Boolean);
  const all = normaliseName(guessTitle).split(' ').filter(Boolean);
  if (!have.length || !all.length) return false;
  const long = all.filter((word) => word.length >= 3);
  const wanted = long.length ? long : all;
  return wanted.every((word) => have.some((other) => other.startsWith(word) || word.startsWith(other)));
};

/** True when a book in the library is named by both the author and the title. */
const libraryFit = (book, guess) => authorFits(book.author_name, guess.author)
  && titleFitsBook(book.title, guess.title);

/** The same filename read the other way round: `Author - Title` as `Title - Author`. */
function swappedGuess(guess) {
  if (!guess.author || !guess.title) return null;
  if (normaliseName(guess.author) === normaliseName(guess.title)) return null;
  return { title: guess.author, author: guess.title, isbn: guess.isbn || '' };
}

/** A target only when the evidence is strong enough to file without a look. */
function confidentTarget(file) {
  // Two readings of the filename each fit a different book: ask a person.
  if (file.ambiguous) return null;
  // The library comes first: a filename that clearly names one book it holds
  // needs no guesswork and no upstream lookup.
  const inLibrary = file.suggestions.filter((row) => row.libraryFit);
  if (inLibrary.length === 1) return { bookId: inLibrary[0].id };
  // The library can hold two editions, such as "Title" and "Title (Revised…)".
  // Only the one whose title the filename names exactly is safe to pick.
  if (inLibrary.length > 1) {
    const exact = inLibrary.filter((row) => normTitle(row.title) === normTitle(file.guess.title));
    return exact.length === 1 ? { bookId: exact[0].id } : null;
  }
  // One volume of a series is named by its number, not by the cut-off title.
  const volumes = file.suggestions.filter((row) => row.seriesMatch);
  if (volumes.length === 1) return { bookId: volumes[0].id };
  const suggestion = file.suggestions[0];
  if (suggestion && suggestion.score >= 3
    && normTitle(suggestion.title) === normTitle(file.guess.title)) {
    return { bookId: suggestion.id };
  }
  const match = file.matches[0];
  if (match && match.score >= 8) {
    return { work: { foreignId: match.foreignId, title: match.title, author: match.author, authorKey: match.authorKey, year: match.year } };
  }
  return null;
}

/**
 * Every file in downloads the library does not already own, with the books whose
 * titles fit it best and the Open Library works that fit the filename. Library
 * suggestions come first: an existing book is always the safer import target.
 * A folder of audio tracks is one candidate, because a 30-track audiobook is one
 * book, not thirty.
 */
export async function listCandidates() {
  const settings = getSettings();
  const root = settings.downloadsFolder;
  if (!root) return { root, files: [], truncated: false, lookupLimited: false };

  const { files: onDisk, truncated } = await walk(root);
  const known = new Set(all('SELECT path FROM book_files').map((row) => path.resolve(row.path)));
  const books = all(`SELECT b.id, b.title, b.media_type, b.series, b.series_index, a.name AS author_name,
      (SELECT format FROM book_files f WHERE f.book_id = b.id ORDER BY id LIMIT 1) AS file_format
    FROM books b JOIN authors a ON a.id = b.author_id`);

  // Group the tracks of an audiobook: one folder below downloads is one book.
  const loose = [];
  const audioFolders = new Map();
  for (const file of onDisk) {
    if (!isAudioFile(file)) { loose.push({ path: file, paths: [file] }); continue; }
    const dir = path.dirname(file);
    const list = audioFolders.get(dir) || [];
    list.push(file);
    audioFolders.set(dir, list);
  }
  for (const [dir, list] of audioFolders) {
    list.sort();
    if (list.length > 1) loose.push({ path: dir, paths: list, folder: true });
    else loose.push({ path: list[0], paths: list });
  }

  const files = [];
  for (const candidate of loose) {
    if (candidate.paths.every((file) => known.has(path.resolve(file)))) continue;
    const stat = await fsp.stat(candidate.paths[0]).catch(() => null);
    if (!stat) continue;

    const parsed = guessFromPath(candidate.path, root);
    parsed.isbn = isbnFromPath(candidate.path);
    // Check the library first: a name like `Author - Title` can be read
    // backwards when the title looks like a person's name, so try both
    // readings and keep the one that clearly names a single book.
    const other = swappedGuess(parsed);
    let guess = parsed;
    let ambiguous = false;
    if (other) {
      const parsedFits = books.filter((book) => libraryFit(book, parsed));
      const otherFits = books.filter((book) => libraryFit(book, other));
      if (otherFits.length && !parsedFits.length) {
        // The swapped reading names books the library holds, even when more
        // than one edition fits ("Title" and "Title (Revised…)").
        guess = other;
      } else if (parsedFits.length && !otherFits.length) {
        guess = parsed;
      } else if (parsedFits.length === 1 && otherFits.length === 1 && parsedFits[0].id !== otherFits[0].id) {
        ambiguous = true;
      } else if (!parsedFits.length && !otherFits.length) {
        // Neither reading names a book in the library: the side that is a known
        // author is the author.
        const parsedAuthorKnown = books.some((book) => authorFits(book.author_name, parsed.author));
        const otherAuthorKnown = books.some((book) => authorFits(book.author_name, other.author));
        if (otherAuthorKnown && !parsedAuthorKnown) guess = other;
      }
    }
    const suggestions = books
      .map((book) => {
        const seriesMatch = matchesSeriesVolume(`${candidate.path} ${guess.title} ${guess.author}`, book);
        const fit = libraryFit(book, guess);
        const score = titleScore(candidate.path, book.title) + (guess.title ? titleScore(guess.title, book.title) : 0)
          + (guess.author && normaliseName(book.author_name).includes(normaliseName(guess.author)) ? 1 : 0)
          + (seriesMatch ? 20 : 0) + (fit ? 5 : 0);
        return {
          id: book.id, title: book.title, author: book.author_name, mediaType: book.media_type,
          hasFile: !!book.file_format, seriesMatch, libraryFit: fit, score,
        };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .slice(0, 5);

    files.push({
      path: candidate.path,
      paths: candidate.paths,
      folder: !!candidate.folder,
      fileCount: candidate.paths.length,
      relative: path.relative(root, candidate.path),
      format: candidate.folder ? 'audiobook' : path.extname(candidate.path).slice(1).toLowerCase(),
      size: stat.size,
      // The watcher checks this to leave a file that is still being written.
      mtimeMs: stat.mtimeMs,
      guess,
      ambiguous,
      suggestions,
      matches: [],
      lookupError: null,
    });
  }

  // Every distinct guess is asked about at most once, a few at a time, and only
  // the first few guesses: the rest keep their library suggestions and say so.
  const pending = [...new Map(files
    .filter((file) => file.guess.title || file.guess.isbn)
    .map((file) => [JSON.stringify({ title: file.guess.title, author: file.guess.author, isbn: file.guess.isbn }),
      { title: file.guess.title, author: file.guess.author, isbn: file.guess.isbn }])).values()];
  const lookedUp = pending.slice(0, METADATA_LOOKUPS);
  await mapLimit(lookedUp, LOOKUP_CONCURRENCY, (guess) => lookupWork(guess));

  // No network here: rows beyond the cap read the cache and stay on their
  // library suggestions, which is what keeps opening the screen bounded.
  for (const file of files) {
    const { matches, error, pending: waiting } = cachedLookup(file.guess);
    file.matches = matches;
    file.lookupError = error;
    file.lookupPending = !!waiting;
    file.target = confidentTarget(file);
    file.confident = !!file.target;
  }

  return {
    root,
    files,
    truncated,
    // More files than one screen will ask about: the rest keep their library
    // suggestions and say so, instead of disappearing without a word.
    lookupLimited: pending.length > lookedUp.length,
  };
}

/** A book row by its Open Library work id, if the library already holds it. */
function bookWithAuthor(bookId) {
  return get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.id = ?', Number(bookId));
}

/**
 * The book a file describes, created on the spot when Open Library knows it and
 * the library does not. The same work is reused by id, by normalised title and
 * author, and by ISBN: importing the EPUB and then the M4B of one book must land
 * on one row, not two, and the same is true when two Open Library records
 * describe the same title.
 */
export async function bookFromWork(work, source, {
  workDetails = getWorkDetails,
  workEdition = getWorkEdition,
  catalogue = wikidataCatalogue,
  coverResolver = resolveCover,
} = {}) {
  const foreignId = String(work?.foreignId || '').trim();
  if (!foreignId || /^local-/.test(foreignId)) return null;

  const existing = get('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE b.foreign_id = ?', foreignId);
  if (existing) return existing;

  const details = await workDetails(foreignId).catch(() => null);
  const title = String(work.title || details?.title || '').trim();
  const authorName = String(work.author || '').trim();
  if (!title || !authorName) return null;

  // Same book, different Open Library record: match the shelf on title + author.
  const sameAuthor = all('SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE lower(a.name) = lower(?)', authorName);
  const sameTitle = sameAuthor.find((row) => normTitle(row.title) === normTitle(title));
  if (sameTitle) return sameTitle;

  const edition = await workEdition(foreignId).catch(() => null);
  const isbn = String(edition?.isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (isbn) {
    const byIsbn = get("SELECT b.*, a.name AS author_name FROM books b JOIN authors a ON a.id = b.author_id WHERE replace(upper(COALESCE(b.isbn, '')), '-', '') = ?", isbn);
    if (byIsbn) return byIsbn;
  }

  let authorKey = String(work.authorKey || '').trim();
  let author = authorKey ? get('SELECT * FROM authors WHERE foreign_id = ?', authorKey) : null;
  if (!author) author = get('SELECT * FROM authors WHERE name = ? COLLATE NOCASE', authorName);
  if (!author && !authorKey) {
    // Hardcover search hits carry no author id, so resolve the name first.
    authorKey = await findAuthorKey(authorName).catch(() => '');
    if (authorKey) author = get('SELECT * FROM authors WHERE foreign_id = ?', authorKey);
  }
  if (!author) {
    const created = run(
      'INSERT INTO authors(foreign_id, name, sort_name, description, image_url, monitored, folder, added_at) VALUES(?,?,?,?,?,?,?,?)',
      // Like adding a book: the imported book is monitored, the new author is not,
      // so their whole bibliography does not become wanted.
      authorKey || `local-${Date.now()}`, authorName, sortName(authorName), '', '', 0,
      path.join(getSettings().rootFolder, sanitize(authorName)), now()
    );
    author = get('SELECT * FROM authors WHERE id = ?', Number(created.lastInsertRowid));
  }

  // The work record carries the description and the series; the printings carry
  // a jacket, which resolveCover picks below.
  let releaseDate = details?.releaseDate || (work.year ? `${String(work.year).slice(0, 4)}-01-01` : null);
  let series = details?.series || '';
  let seriesIndex = details?.seriesIndex || '';
  let seriesRef = details?.seriesRef || '';
  if (!series) {
    // Open Library only carries a series when someone filled it in on the work;
    // Wikidata knows the series and the volume number for most commercial books.
    const known = await catalogue(authorName).catch(() => null);
    const hit = known?.entries?.get(normTitle(title));
    if (hit?.series) {
      series = hit.series;
      seriesIndex = hit.seriesIndex || '';
      seriesRef = hit.seriesRef || '';
      releaseDate = releaseDate || hit.releaseDate || null;
    }
  }
  const created = run(
    `INSERT INTO books(author_id, foreign_id, title, sort_title, release_date, overview, cover_url, monitored,
       status, added_at, media_type, publisher, page_count, isbn, language, series, series_index, series_ref,
       series_checked, cover_checked)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    author.id, foreignId, title, sortTitle(title), releaseDate,
    details?.overview || '', details?.coverUrl || '', 1, 'wanted', now(),
    isAudioFile(source) ? 'audiobook' : 'ebook',
    edition?.publisher || null, edition?.pageCount || null, edition?.isbn || null, edition?.language || null,
    // No series found yet leaves the book in the series queue, not marked done.
    series, seriesIndex, seriesRef, series ? 1 : 0, 1
  );
  const bookId = Number(created.lastInsertRowid);
  await coverResolver(bookId).catch(() => {});
  logEvent('bookAdded', title, `Added from a manual import (${authorName})`, bookId);
  return bookWithAuthor(bookId);
}

/**
 * Puts one file (or every track of an audiobook folder) into the library,
 * following the import mode: move, hardlink or copy. A link or a copy leaves
 * the download in place, so a torrent keeps seeding it.
 */
export async function applyManualImport({ path: filePath, paths: filePaths, bookId, work }) {
  const settings = getSettings();
  const downloads = path.resolve(settings.downloadsFolder || '');
  const listed = Array.isArray(filePaths) && filePaths.length ? filePaths : [filePath];
  const sources = [...new Set(listed.map((entry) => path.resolve(String(entry || ''))))].filter(Boolean);
  if (!sources.length || !sources[0]) throw fail(400, 'Pick a file to import');
  if (!downloads) throw fail(400, 'Set a downloads folder first');
  for (const source of sources) {
    if (!isInside(downloads, source)) throw fail(400, 'Only files inside the downloads folder can be imported');
  }

  // A folder of tracks is one audiobook; anything else must be a book file.
  const first = await fsp.stat(sources[0]).catch(() => null);
  const folder = sources.length > 1 || !!first?.isDirectory();
  const tracks = [];
  if (folder) {
    for (const source of sources) {
      const stat = await fsp.stat(source).catch(() => null);
      if (!stat) throw fail(400, 'That folder is no longer in downloads');
      if (stat.isDirectory()) {
        const entries = await fsp.readdir(source, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && hasBookExtension(entry.name)) tracks.push(path.join(source, entry.name));
        }
      } else if (hasBookExtension(source)) {
        tracks.push(source);
      }
    }
    if (!tracks.length) throw fail(400, 'That folder holds no audiobook files');
  } else {
    if (!first || !first.isFile()) throw fail(400, 'That file is no longer in downloads');
    if (!hasBookExtension(sources[0])) throw fail(400, 'That is not a book or audiobook file');
    tracks.push(sources[0]);
  }

  const source = tracks[0];
  const book = bookId
    ? bookWithAuthor(bookId)
    : await bookFromWork(work, source);
  if (!book) throw fail(404, 'Pick the book this file belongs to');

  const author = { name: book.author_name };
  const format = path.extname(source).slice(1).toLowerCase();
  const multiFile = folder || (book.media_type === 'audiobook' && format !== 'm4b' && format !== 'm4a');

  if (multiFile) {
    const dir = buildAudiobookDir(book, author);
    const moved = [];
    for (const track of tracks) {
      const target = availablePath(path.join(dir, sanitize(path.basename(track))));
      await placeFile(track, target, settings.importMode || 'move');
      const size = (await fsp.stat(target)).size;
      run(
        `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(book_id, path) DO UPDATE SET size = excluded.size, format = excluded.format,
           quality = excluded.quality, added_at = excluded.added_at`,
        book.id, target, size, path.extname(target).slice(1).toLowerCase(), 'manual', now()
      );
      moved.push(target);
    }
    run("UPDATE books SET status = 'available', monitored = 1, media_type = 'audiobook' WHERE id = ?", book.id);
    for (const track of tracks) await pruneEmptyDirs(path.dirname(track), downloads);
    logEvent('imported', book.title, `Manually imported ${moved.length} audiobook file${moved.length === 1 ? '' : 's'}`, book.id);
    notify('imported', { title: book.title, bookId: book.id, message: `Manually imported ${path.basename(dir)}` }).catch(() => {});
    return { ok: true, bookId: book.id, path: dir, format: 'audiobook', files: moved.length, replaced: false };
  }

  const previous = get('SELECT * FROM book_files WHERE book_id = ? AND format = ?', book.id, format);
  const target = availablePath(buildImportPath(book, author, { format }), previous?.path);

  // move by default; a hardlink keeps a torrent seeding, a copy keeps the
  // download entirely. Both leave the source where it is.
  await placeFile(source, target, settings.importMode || 'move');
  const size = (await fsp.stat(target)).size;
  run(
    `INSERT INTO book_files(book_id, path, size, format, quality, added_at) VALUES(?,?,?,?,?,?)
     ON CONFLICT(book_id, path) DO UPDATE SET size = excluded.size, format = excluded.format,
       quality = excluded.quality, added_at = excluded.added_at`,
    book.id, target, size, format, 'manual', now()
  );
  run("UPDATE books SET status = 'available', monitored = 1 WHERE id = ?", book.id);
  // A row matched to a file may still have no series: put it back in line.
  run("UPDATE books SET series_checked = 0 WHERE id = ? AND TRIM(COALESCE(series, '')) = ''", book.id);
  if (previous && path.resolve(previous.path) !== path.resolve(target)) {
    run('DELETE FROM book_files WHERE id = ?', previous.id);
    await fsp.rm(previous.path, { force: true }).catch(() => {});
  }
  await embedBookMetadata(book, target).catch(() => {});
  await pruneEmptyDirs(path.dirname(source), downloads);

  logEvent('imported', book.title, `Manually imported ${path.basename(source)}`, book.id);
  notify('imported', { title: book.title, bookId: book.id, message: `Manually imported ${path.basename(target)}` }).catch(() => {});
  return { ok: true, bookId: book.id, path: target, format, files: 1, replaced: !!previous };
}

/**
 * Imports the rows a person confirmed in one action. Each entry is the target
 * the screen already showed, so nothing is guessed twice; failures are returned
 * per file instead of stopping the batch.
 */
export async function applyManualImportBatch(items = []) {
  const results = [];
  for (const item of Array.isArray(items) ? items.slice(0, 200) : []) {
    try {
      const result = await applyManualImport({
        path: item?.path, paths: item?.paths, bookId: item?.bookId, work: item?.work,
      });
      results.push({ path: item?.path, ok: true, target: result.path, bookId: result.bookId, files: result.files });
    } catch (err) {
      results.push({ path: item?.path, ok: false, error: err.message });
    }
  }
  return {
    imported: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
    results,
  };
}

/** Books a person can pick from in the manual import screen. */
export function importTargets() {
  return all(`SELECT b.id, b.title, b.media_type, a.name AS author_name
    FROM books b JOIN authors a ON a.id = b.author_id
    ORDER BY a.sort_name COLLATE NOCASE, b.sort_title COLLATE NOCASE`);
}

export { libraryRoot };
