// Catalogue search tries more than one query and more than one source.
// Open Library misses some commercial titles; Google Books is the fallback.
// Manual search is not filtered by a metadata profile.
import { searchBooks } from './metadata.js';

const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();

/** Title-only, author-only, and the phrase as typed. A two-word name is the author when the rest is longer. */
export function searchPlans(text) {
  const raw = clean(text);
  if (!raw) return [];
  const parts = raw.split(' ');
  const plans = [raw];
  if (parts.length >= 3) {
    plans.push(parts.slice(0, -2).join(' '));
    plans.push(parts.slice(-2).join(' '));
  }
  return [...new Set(plans)];
}

const norm = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function hitScore(query, hit) {
  const wanted = norm(query);
  const title = norm(hit?.title);
  const author = norm(hit?.authorName || hit?.author);
  if (!wanted || !title) return 0;
  let score = 0;
  if (title === wanted || wanted === `${title} ${author}`.trim()) score += 5;
  if (title.includes(wanted) || wanted.includes(title)) score += 3;
  if (author && (wanted.includes(author) || author.includes(wanted))) score += 2;
  const words = wanted.split(' ').filter((word) => word.length > 2);
  score += words.filter((word) => title.includes(word) || author.includes(word)).length;
  return score;
}

function dedupe(hits) {
  const seen = new Map();
  for (const hit of hits) {
    const key = hit.foreignId || `${norm(hit.title)}|${norm(hit.authorName)}`;
    const current = seen.get(key);
    if (!current || (hit.coverUrl && !current.coverUrl)) seen.set(key, hit);
  }
  return [...seen.values()];
}

async function itunesBooks(query) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=ebook&limit=50`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Shelfarr/1.0' } });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.results || []).map((item) => ({
    foreignId: `itunes-${item.trackId}`,
    title: clean(item.trackName),
    authorName: clean(item.artistName),
    authorKey: item.artistId ? `itunes-author-${item.artistId}` : '',
    releaseDate: item.releaseDate ? String(item.releaseDate).slice(0, 10) : null,
    coverUrl: String(item.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
    language: [],
    overview: clean(item.description || ''),
    source: 'itunes',
  })).filter((hit) => hit.title);
}

async function audibleBooks(query) {
  const headers = { 'User-Agent': 'Shelfarr/1.0' };
  const pull = async (params) => {
    const url = `https://api.audible.com/1.0/catalog/products?${params}&num_results=50&products_sort_by=Relevance&response_groups=contributors,product_desc,product_attrs,media`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers });
    if (!res.ok) return [];
    const data = await res.json();
    return data.products || [];
  };
  const words = clean(query).split(' ').length;
  const batches = [pull(`keywords=${encodeURIComponent(query)}`)];
  if (words >= 2 && words <= 3) batches.push(pull(`author=${encodeURIComponent(query)}`));
  const products = (await Promise.all(batches)).flat();
  return products.map((item) => ({
    foreignId: `audible-${item.asin}`,
    title: clean(item.title),
    authorName: clean(item.authors?.[0]?.name || ''),
    authorKey: item.authors?.[0]?.asin ? `audible-author-${item.authors[0].asin}` : '',
    releaseDate: item.release_date ? String(item.release_date).slice(0, 10) : null,
    coverUrl: String(item.product_images?.['500'] || item.product_images?.['1000'] || ''),
    language: item.language ? [String(item.language).slice(0, 2).toLowerCase()] : [],
    overview: clean(item.merchandising_summary || item.publisher_summary || ''),
    source: 'audible',
  })).filter((hit) => hit.title);
}

async function googleBooks(query) {
  const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(query)}&maxResults=8`;
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Shelfarr/1.0' } });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.items || []).map((item) => {
    const info = item.volumeInfo || {};
    return {
      foreignId: `gbooks-${item.id}`,
      title: clean(info.title),
      authorName: clean(info.authors?.[0] || ''),
      authorKey: '',
      releaseDate: info.publishedDate ? String(info.publishedDate).slice(0, 10) : null,
      coverUrl: String(info.imageLinks?.thumbnail || '').replace(/^http:/, 'https:'),
      language: info.language ? [info.language] : [],
      overview: clean(info.description || ''),
      source: 'google',
    };
  }).filter((hit) => hit.title);
}

/** The hit's title is the query, or the title left after a trailing two-word author. */
export function titlesAgree(query, hit) {
  const title = norm(hit?.title);
  const wanted = norm(query);
  if (!title || !wanted) return false;
  if (title === wanted || wanted.startsWith(`${title} `) || title.startsWith(`${wanted} `) || title.startsWith(wanted)) return true;
  const parts = clean(query).split(' ');
  if (parts.length >= 3) {
    const head = norm(parts.slice(0, -2).join(' '));
    if (head && (title === head || title.startsWith(`${head} `) || head.startsWith(`${title} `))) return true;
  }
  return false;
}

/**
 * Search by the phrase, then by title and by author. A later provider runs
 * when earlier ones only returned other books by the same author.
 */
export async function searchCatalogue(text, { providers = [searchBooks, itunesBooks, audibleBooks, googleBooks] } = {}) {
  const plans = searchPlans(text);
  if (!plans.length) return [];
  const fallback = [];
  for (const provider of providers) {
    const found = [];
    for (const plan of plans) {
      const rows = await provider(plan).catch(() => []);
      found.push(...(Array.isArray(rows) ? rows : []));
    }
    const ranked = dedupe(found).map((hit) => ({ ...hit, score: hitScore(text, hit) }))
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score);
    fallback.push(...ranked);
    if (ranked.some((hit) => titlesAgree(text, hit))) return ranked;
  }
  return dedupe(fallback).sort((a, b) => b.score - a.score);
}
