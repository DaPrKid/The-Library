// Author identity checks. A catalogue search often returns a different person
// first (Wikipedia's top hit for "Anna Zaires" is Zelda Fitzgerald). A bio or
// an author id is used only when the name matches and, when we already know a
// book, the bibliography overlaps those works.

export function normPerson(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/['’.]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The same person, not a coauthor credit or a longer title. */
export function namesAgree(wanted, candidate) {
  const left = normPerson(wanted);
  const right = normPerson(candidate);
  return !!left && left === right;
}

/** True when this person is one of the names in a joint credit. */
export function creditedTo(wanted, credit) {
  const people = String(credit || '')
    .split(/\s*(?:,|&|\/|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  return people.some((person) => namesAgree(wanted, person));
}

/** Loose title key: case, punctuation and a trailing subtitle are ignored. */
export function looseTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[:–—-].*$/, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^(the|a|an)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function titlesOverlap(left, right) {
  const known = new Set((left || []).map(looseTitle).filter(Boolean));
  if (!known.size) return false;
  return (right || []).some((title) => known.has(looseTitle(title)));
}

/** A page or record title is this person, not the first unrelated search hit. */
export function titleIsPerson(name, title) {
  const wanted = normPerson(name);
  const got = normPerson(title);
  if (!wanted || !got) return false;
  if (wanted === got) return true;
  if (!got.startsWith(`${wanted} `)) return false;
  return /^(author|writer|novelist|poet)$/.test(got.slice(wanted.length).trim());
}

/**
 * A biography may be stored only when it is about this author. An empty bio is
 * fine. One whose first sentence names someone else, or that reads as another
 * person's life and never mentions this surname, is not.
 */
export function bioMatchesAuthor(name, text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (!body) return true;
  const parts = normPerson(name).split(' ').filter((part) => part.length > 2);
  const surname = parts[parts.length - 1] || '';
  const folded = normPerson(body);
  if (surname && folded.includes(surname)) return true;
  const first = body.split(/[.!?]/)[0] || '';
  const subject = first.match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/);
  if (subject && !namesAgree(name, subject[1])) return false;
  if (/\b(?:was|is)\s+an?\b/i.test(first)) return false;
  return true;
}

/**
 * Which of these name-matched catalogues may be trusted. With no known works,
 * an exact name is enough. With known works, a catalogue must share a title
 * with them or with a catalogue that already does, so a same-named stranger
 * cannot supply the bio or the book list.
 */
export function trustedCatalogueIndexes(catalogues, knownTitles = []) {
  const trusted = new Set();
  const known = (knownTitles || []).map(looseTitle).filter(Boolean);
  if (!known.length) {
    catalogues.forEach((_, index) => trusted.add(index));
    return trusted;
  }
  catalogues.forEach((catalogue, index) => {
    if (titlesOverlap(known, catalogue.titles || [])) trusted.add(index);
  });
  let grew = true;
  while (grew) {
    grew = false;
    const pool = [...trusted].flatMap((index) => catalogues[index].titles || []);
    catalogues.forEach((catalogue, index) => {
      if (trusted.has(index) || !pool.length) return;
      if (titlesOverlap(pool, catalogue.titles || [])) {
        trusted.add(index);
        grew = true;
      }
    });
  }
  return trusted;
}

/** Real Open Library, rather than a test double pointed at a local server. */
export function liveMetadata() {
  const raw = process.env.OPEN_LIBRARY_URL || 'https://openlibrary.org';
  try {
    const host = new URL(raw).hostname;
    return host === 'openlibrary.org' || host.endsWith('.openlibrary.org');
  } catch {
    return true;
  }
}
