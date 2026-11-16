// How strictly a file's embedded tags have to agree with a catalogue hit.
export const MATCH_MODES = {
  strict: {
    label: 'Strict',
    summary: 'A clean title field whose nearby text the catalogue can explain. A conflicting series position invalidates that field.',
    allows: ['Book title', 'Known accurate metadata'],
    blocks: ['Unknown extra words', 'Conflicting book data', 'Same series, different position'],
  },
  balanced: {
    label: 'Balanced',
    summary: 'The best-explained title wins even with unrelated noise. A title that is only the series name loses when every title field points somewhere else.',
    allows: ['Book title', 'Accurate author or narrator', 'Unrelated extra words', 'Same series, different position'],
    blocks: ['Another book title fits better', 'Only series-title fields with a different position'],
  },
  loose: {
    label: 'Loose',
    summary: 'The best title match wins, even when the tags are messy. A series-position conflict does not block a better title.',
    allows: ['Book title', 'Same series, different position', 'Messy extra words'],
    blocks: ['Another book title fits better', 'Only series-title fields with a different position'],
  },
};

export function matchModeOf(value) {
  return MATCH_MODES[value] ? value : 'balanced';
}

/**
 * Confidence for one hit. Zero means the file stays unmatched in this mode.
 * `filenameFallback` is only consulted by the caller when tags produced nothing.
 */
export function matchConfidence(mode, hit, { seriesConflict = false } = {}) {
  const selected = matchModeOf(mode);
  const titleOk = !!hit?.titleOk;
  const authorOk = !!hit?.authorOk;
  if (!titleOk) return 0;
  if (selected === 'strict') {
    if (!authorOk || seriesConflict) return 0;
    return 0.92;
  }
  if (selected === 'loose') return authorOk ? 0.84 : 0.7;
  if (seriesConflict && !authorOk) return 0;
  return authorOk ? 0.9 : 0.62;
}
