// Catalogue blurbs arrive as markdown, wiki markup and citation dumps. The page
// shows the prose only. Tags are removed, never rendered, so a description
// cannot carry markup into the page.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value) {
  return value
    .replace(/&#(\d+);/g, (match, code) => {
      const n = Number(code);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code) => {
      const n = Number.parseInt(code, 16);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    })
    .replace(/&([a-z]+);/gi, (match, name) => (name.toLowerCase() in NAMED ? NAMED[name.toLowerCase()] : match));
}

/**
 * Readable prose from an Open Library description or an author biography.
 * Inventory lists ("Contains" plus links to other works), source notes,
 * citation markers and raw URLs are dropped. The story or biography itself
 * is kept, including its paragraphs. Nothing is cut short for length.
 */
export function cleanProse(value = '') {
  let text = String(value ?? '').replace(/\u0000/g, '');
  if (!text.trim()) return '';
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, '\n\n');
  text = text.replace(/<li\b[^>]*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = decodeEntities(text);

  const kept = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (/^-{3,}$/.test(trimmed)) break;
    if (/^\*{0,2}(contains|also contained in)\*{0,2}\s*:?\s*$/i.test(trimmed)) break;
    if (/^\[\d+\]:\s*\S+/.test(trimmed)) continue;
    if (/^[-*]\s+\[[^\]]+\]\([^)\s]+\)\s*$/.test(trimmed)) continue;
    if (/^https?:\/\/\S+$/.test(trimmed)) continue;
    kept.push(line);
  }
  text = kept.join('\n');

  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  text = text.replace(/\[([^\]]*)\]\((?:https?:\/\/|\/)[^)]*\)/g, '$1');
  text = text.replace(/\(\s*\[source\]\[\d+\]\s*\)/gi, '');
  text = text.replace(/\[source\]\[\d+\]/gi, '');
  text = text.replace(/\[\[\d+\]\]/g, '');
  text = text.replace(/\[\d+\]/g, '');
  text = text.replace(/\{\{[^}]*\}\}/g, '');
  text = text.replace(/'{2,}/g, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/(^|[\s])\*([^*\n]+)\*(?=[\s.,;:!?]|$)/g, '$1$2');
  text = text.replace(/https?:\/\/\S+/g, '');
  text = text.replace(/[ \t]+\n/g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.replace(/[ \t]{2,}/g, ' ');
  text = text.replace(/[ \t]+([.,;:!?])/g, '$1');
  text = text.replace(/\(\s*\)/g, '');
  return text.trim();
}
