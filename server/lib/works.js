// One shelf row per work. "Close Liaisons" and "Close Liaisons (The Krinar
// Chronicles: Volume 1)" are the same novel. A translation is an edition of
// that novel, and a box set does not take a row of its own.

const LANG_CODE = {
  german: 'de', deutsch: 'de', french: 'fr', français: 'fr', spanish: 'es', espanol: 'es', español: 'es',
  italian: 'it', italiano: 'it', portuguese: 'pt', português: 'pt', dutch: 'nl', nederlands: 'nl',
  russian: 'ru', polish: 'pl', swedish: 'sv', danish: 'da', norwegian: 'no', finnish: 'fi',
  czech: 'cs', hungarian: 'hu', romanian: 'ro', turkish: 'tr',
  en: 'en', eng: 'en', english: 'en', de: 'de', ger: 'de', fr: 'fr', fre: 'fr', es: 'es', spa: 'es',
  it: 'it', ita: 'it', pt: 'pt', por: 'pt', nl: 'nl', dut: 'nl', ru: 'ru', pl: 'pl', sv: 'sv',
};

const LANGUAGE_NAME = '(german|french|spanish|italian|portuguese|dutch|russian|polish|swedish|danish|norwegian|finnish|czech|hungarian|romanian|turkish|deutsch|français|espanol|español|italiano|nederlands|português|portuguese)';

const ENGLISH_WORD = /^(a|an|the|of|and|or|to|for|from|with|in|on|at|by|my|me|you|your|who|what|when|into|over|than|not|no|its|it|is|be|as)$/i;

const ENGLISH_HINT = /\b(a|an|the|of|and|or|to|for|from|with|in|on|my|me|you|your|who|than|into|over|not|love|mine|night|nights|dark|darker|girl|prince|dream|dreams|code|city|man|men|day|days|white|black|last|human|humans|thought|thoughts|mind|heart|soul|blood|fire|ice|shadow|king|queen|house|street|wall|angel|angels|cage|devil|beauty|beautiful|terrible|forever|destiny|obsession|captive|capture|bind|keep|hold|twist|claim|close|chained|swept|away|addicted|addiction|savage|taken|taste|other|worlds|world|alpha|dangerous|romance|novel|billionaire|titan|walker|hunter|ender|chaser|spell|realm|sorcery|mirrors|smoke|vampires|magic|prophecy|psychic|fantasy|misdirection|misfortune|teller|reluctant|tricked|royally|hard|ware|byte|octopus|octopuses|sextuplet|fit|puppy|deal|transcendence|enlightened|elders|readers|pushers|stopper|time|haven|limbo|paradise|chains|shackles|fate|lair|rake|grump|nanny|dog|expose|liaisons|remembrance|tormentor|stock|upgrade|machines|machine|dimensions|dimension|cyber|virtual|royal|illusion|sweeter|hate|club|story|chronicles|series|betrothal|urban|spade|romcom|standalones|dragons|scrolls|misery|midnight|sleight|paranormal)\b/i;

const FOREIGN_WORD = /\b(der|die|das|den|dem|des|de|ein|eine|und|für|uber|über|von|mein|meine|mit|aus|auf|buch|band|teil|ausgabe|ich|mich|dich|moi|toi|les|une|dans|pour|mon|du|au|aux|chez|el|los|las|del|una|por|para|con|gli|della|delle|nel|nella|edizione|edicion|edición|édition|het|een|van|voor|niet|uma|dos|das|nao|não|com|di|da|do|le|la|il|lo|un|et|ou|und|sechsling|probiert)\b/i;
const FOREIGN_SERIES = /\b(chroniken|chroniques|crónicas|cronache|reihe)\b|\bserie\b(?!s)/i;
const GERMAN_LETTER = /[äöüß]/i;
const DUTCH_SPELLING = /\b\w*aa\w*\b|\b\w*ij\w*\b/i;
const NAME_OK = /^(krinar|molotov|sasha|bailey|korum|gomorrah|gomorra|titan|wall|street)$/i;

/** Languages a metadata profile allows. An empty profile means English. */
export function allowedLanguages(profile) {
  const raw = String(profile?.languages || '').trim();
  if (!raw) return ['en'];
  const codes = raw.split(/[, ]+/).map((item) => LANG_CODE[item.toLowerCase()] || item.toLowerCase()).filter(Boolean);
  return codes.length ? codes : ['en'];
}

function fold(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/['’]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9äöüß]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Series suffix, volume marker, and punctuation removed. */
export function coreTitle(title) {
  let text = String(title || '');
  text = text.replace(/\s*\[[^[\]]+\]\s*/g, ' ');
  text = text.replace(new RegExp(`\\s*[\\[({][^\\][)}]*${LANGUAGE_NAME}\\s+edition[^\\][)}]*[\\]})]\\s*`, 'gi'), ' ');
  text = text.replace(/\s*\([^)]*(?:volume|vol\.?|book|buch|tome|tomes|band|teil|#)\s*[\d.]+[^)]*\)\s*/gi, ' ');
  text = text.replace(/\s*\([^)]*(?:series|chronicles|chroniken|chroniques|crónicas|cronache)\s*\)\s*/gi, ' ');
  text = text.replace(/\s*[\[(]\s*\d+\s*\/\s*\d+\s*[\])]\s*/g, ' ');
  text = text.replace(/\s*#\s*\d+\s*$/g, ' ');
  text = text.replace(/\s*[:–—-]\s*(?:the\s+)?[\w'’\s]{0,48}(?:chronicles|series|trilogy|duology|saga)\s*$/i, ' ');
  text = text.replace(/\s*:\s+[\w'’\s]{0,40}\d+\s*$/i, ' ');
  text = text.replace(/^(the|a|an)\s+/i, '');
  return fold(text);
}

function indexOf(book) {
  return String(book?.series_index ?? book?.seriesIndex ?? '').trim();
}

export function positionOf(book) {
  const index = indexOf(book);
  if (/^\d+(?:\.\d+)?$/.test(index)) return index;
  const title = String(book?.title || '');
  const numbered = title.match(/(?:volume|vol\.?|book|buch|tome|band|teil|#)\s*(\d+(?:\.\d+)?)/i);
  return numbered ? numbered[1] : '';
}

/** A box set, omnibus, or numbered span. Not a volume to list on its own. */
export function isCollection(book) {
  const index = indexOf(book);
  if (/\d\s*[-–—]\s*\d/.test(index) || /partial/i.test(index)) return true;
  if (/,/.test(index) && /\d/.test(index)) return true;
  const title = String(book?.title || '');
  if (/collected|omnibus|box\s*set|complete history|complete trilogy|complete series|complete collection|compilation|\(\s*series\s*\)/i.test(title)) return true;
  if (/\b(bundle|collection|duology|trilogy|complete)\b/i.test(title)) return true;
  if (/\bbooks?\s+\d+\s*[,&]/i.test(title)) return true;
  if (/\b\w+\s+me\s*(?:&|and)\s*\w+\s+me\b/i.test(title)) return true;
  if (/\bfor\s+\w+\s+speakers\b|\bby reading\b|\bcolou?ring book\b/i.test(title)) return true;
  const series = fold(book?.series).replace(/\bseries\b/g, '').trim();
  const named = coreTitle(title);
  if (series && named && series === named && !positionOf(book)) return true;
  return false;
}

function englishGloss(title) {
  const match = String(title || '').match(/\[([^[\]]+)\]\s*$/);
  if (!match) return '';
  const gloss = match[1].trim();
  if (new RegExp(`^${LANGUAGE_NAME}\\s+edition$`, 'i').test(gloss)) return '';
  return gloss;
}

function mentionedLanguage(text) {
  const match = String(text || '').match(new RegExp(`\\b${LANGUAGE_NAME}\\b(?:\\s+\\w+){0,8}\\s+edition\\b`, 'i'))
    || String(text || '').match(new RegExp(`\\b${LANGUAGE_NAME}\\s+edition\\b`, 'i'));
  return match ? LANG_CODE[match[1].toLowerCase()] || '' : '';
}

function englishHead(title) {
  const parts = String(title || '').split(/\s+[-–—]\s+/);
  if (parts.length < 2) return String(title || '');
  const head = parts[0].trim();
  const tail = parts.slice(1).join(' ');
  const tailEnglish = ENGLISH_HINT.test(tail) && !FOREIGN_WORD.test(tail) && !GERMAN_LETTER.test(tail);
  const headEnglish = ENGLISH_HINT.test(head) && !FOREIGN_WORD.test(head) && !GERMAN_LETTER.test(head);
  if (headEnglish && !tailEnglish) return head;
  if (!headEnglish && tailEnglish) return tail;
  return String(title || '');
}

function looksEnglish(text) {
  const title = englishHead(String(text || '').replace(/\s*\[[^[\]]+\]\s*/g, ' '));
  if (!title.trim()) return false;
  if (GERMAN_LETTER.test(title) || DUTCH_SPELLING.test(title) || FOREIGN_WORD.test(title) || FOREIGN_SERIES.test(title)) return false;
  if (/[àáâãåæçìíîïñòóôõøùúûýÿœ]/i.test(String(text || '')) && !/\b(expose|liaisons)\b/i.test(fold(title))) return false;
  if (mentionedLanguage(title)) return false;
  const words = fold(title).split(' ').filter((word) => word.length >= 4);
  const plain = words.every((word) => ENGLISH_HINT.test(word) || NAME_OK.test(word) || !/(zione|ción|ção|ezza|euse|heid|isch|ssale)$/i.test(word));
  if (!words.length) return /^[a-z0-9][a-z0-9' -]{0,40}$/i.test(title);
  const pair = fold(title).split(' ').filter(Boolean);
  if (pair.length === 2 && pair[0] === 'obsession' && NAME_OK.test(pair[1])) return false;
  if (words.every((word) => ENGLISH_HINT.test(word) || NAME_OK.test(word))) return true;
  // "The Stand" and "Misery" are English titles that are not in the hint list.
  if (/^(the|a|an)\b/i.test(title) && plain && !FOREIGN_WORD.test(title)) return true;
  return false;
}

function explicitLanguage(book) {
  return LANG_CODE[String(book?.language || '').trim().toLowerCase()] || '';
}

/** 'en' when the row reads as English, otherwise a language code or 'xx'. */
export function languageOf(book) {
  const tagged = explicitLanguage(book);
  if (tagged) return tagged;
  const named = mentionedLanguage(`${book?.title || ''} ${book?.series || ''}`);
  if (named && !looksEnglish(englishHead(book?.title || ''))) return named;
  const gloss = englishGloss(book?.title);
  if (gloss && looksEnglish(gloss) && !looksEnglish(book?.title)) return 'xx';
  if (looksEnglish(book?.title)) return 'en';
  if (GERMAN_LETTER.test(book?.title || '') || GERMAN_LETTER.test(book?.series || '')) return 'de';
  return 'xx';
}

export function workKey(book) {
  const gloss = englishGloss(book?.title);
  const base = gloss && looksEnglish(gloss) ? gloss : englishHead(book?.title);
  return coreTitle(base).split(' ').filter((word) => word && !ENGLISH_WORD.test(word)).sort().join(' ');
}

/** Title to show: the English gloss, without a trailing series label. */
export function displayTitle(book) {
  const gloss = englishGloss(book?.title);
  let text = gloss && looksEnglish(gloss) && !looksEnglish(book?.title) ? gloss : englishHead(book?.title);
  text = String(text || '')
    .replace(/\s*\([^)]*(?:volume|vol\.?|book|buch|#)\s*[\d.]+[^)]*\)\s*/gi, ' ')
    .replace(/\s*[:–—-]\s*(?:the\s+)?[\w'’\s]{0,48}(?:chronicles|series|trilogy|duology|saga)\s*$/i, ' ')
    .replace(/\s*:\s*thoughts dimensions\s*\d+\s*$/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || book?.title || '';
}

function rank(book) {
  let score = 0;
  if (book.hasFile) score += 100;
  if (book.monitored) score += 40;
  if (languageOf(book) === 'en') score += 30;
  if (/^\d+(?:\.\d+)?$/.test(indexOf(book))) score += 15;
  if (book.series) score += 6;
  if (book.cover_url) score += 4;
  if (book.popularity) score += 3;
  if (book.overview) score += 2;
  score -= Math.min(String(book.title || '').length, 120) / 200;
  return score;
}

/**
 * Works to show. `languages` defaults to English. Each result is the preferred
 * row, with the other copies — translations included — on `editions`.
 */
export function dedupeWorks(books = [], { languages = ['en'] } = {}) {
  const allowed = new Set((languages || []).map((code) => LANG_CODE[code] || code));
  if (!allowed.size) allowed.add('en');
  const collectionKeys = new Set((books || []).filter((book) => book && isCollection(book)).map((book) => workKey(book)).filter(Boolean));
  const clusters = new Map();
  for (const book of books || []) {
    if (!book || isCollection(book)) continue;
    const key = workKey(book);
    if (!key) continue;
    const bucketKey = `${key}|${positionOf(book)}`;
    const current = clusters.get(bucketKey) || [];
    current.push(book);
    clusters.set(bucketKey, current);
  }

  const byCore = new Map();
  for (const [bucketKey, list] of clusters) {
    const core = bucketKey.slice(0, bucketKey.lastIndexOf('|'));
    const group = byCore.get(core) || [];
    group.push({ bucketKey, list });
    byCore.set(core, group);
  }
  const merged = new Map();
  for (const group of byCore.values()) {
    const positioned = group.filter((item) => item.bucketKey.split('|').pop());
    if (positioned.length === 1) {
      const target = positioned[0];
      for (const item of group) {
        if (item !== target) target.list.push(...item.list);
      }
      merged.set(target.bucketKey, target.list);
    } else {
      for (const item of group) merged.set(item.bucketKey, item.list);
    }
  }

  const works = [];
  for (const list of merged.values()) {
    const unique = [];
    const seen = new Set();
    for (const book of list) {
      const id = book.id ?? book.title;
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(book);
    }
    const primary = unique.slice().sort((a, b) => rank(b) - rank(a))[0];
    const title = displayTitle(primary);
    const hinted = unique.map((item) => String(item.title || '').match(/\(([^)]+?)\s*(?:#|volume|book)\s*\d+/i)?.[1] || '').find((name) => name && looksEnglish(name));
    const seriesName = unique.map((item) => item.series).find((name) => name && looksEnglish(name)) || hinted || '';
    const seriesRow = unique.find((item) => item.series && looksEnglish(item.series) && /^\d+(?:\.\d+)?$/.test(indexOf(item)))
      || unique.find((item) => item.series && looksEnglish(item.series));
    const position = unique.map((item) => positionOf(item)).find(Boolean) || '';
    const display = {
      ...primary,
      title,
      series: seriesRow?.series || (looksEnglish(primary.series) ? primary.series : seriesName),
      series_index: seriesRow ? indexOf(seriesRow) : (looksEnglish(primary.series) ? indexOf(primary) : position),
    };
    if (!looksEnglish(title) && !allowed.has(languageOf({ ...display, title }))) continue;
    if (!position && collectionKeys.has(workKey({ ...display, title }))) continue;
    works.push({ ...display, editions: unique });
  }
  return works;
}
