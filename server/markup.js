// Small text and XML helpers shared by the file format writers and converters.
import fs from 'node:fs';

export const escapeXml = (value = '') => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®',
  trade: '™', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', uuml: 'ü', ouml: 'ö',
  auml: 'ä', szlig: 'ß', pound: '£', euro: '€',
};

export const unescapeXml = (value = '') => String(value ?? '')
  .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  })
  .replace(/&#(\d+);/g, (_match, dec) => {
    const code = Number(dec);
    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
  })
  .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => NAMED[name.toLowerCase()] ?? match)
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'")
  .replace(/&amp;/g, '&');

export const decodeEntities = unescapeXml;

/** A plain text version of an HTML/XML fragment, with runs of white space collapsed. */
export const plainText = (html = '') => unescapeXml(String(html ?? '').replace(/<[^>]*>/g, ' '))
  .replace(/\s+/g, ' ')
  .trim();

/** Replaces a file in one step so a failed write never leaves half a book behind. */
export function writeFileAtomic(filePath, data) {
  const temp = `${filePath}.shelfarr-tmp`;
  fs.writeFileSync(temp, data);
  try {
    fs.renameSync(temp, filePath);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}
