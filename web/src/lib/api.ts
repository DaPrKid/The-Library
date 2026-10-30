export interface AuthorLookup {
  foreignId: string;
  name: string;
  sortName: string;
  description?: string;
  workCount?: number;
  topWork?: string;
  alreadyAdded: boolean;
}

export interface Author {
  id: number;
  foreign_id: string;
  name: string;
  sort_name: string;
  description?: string;
  image_url?: string;
  monitored: boolean;
  book_count?: number;
  file_count?: number;
}

export interface BookFile {
  path: string;
  size: number;
  format: string;
  quality?: string;
  added_at: string;
}

export interface Book {
  id: number;
  author_id: number;
  author_name: string;
  title: string;
  release_date: string | null;
  overview?: string;
  cover_url?: string;
  series?: string | null;
  series_index?: string | null;
  monitored: boolean;
  status: 'wanted' | 'downloading' | 'available' | 'missing';
  hasFile: boolean;
  file: BookFile | null;
  file_path?: string;
  file_size?: number;
  file_format?: string;
  file_added_at?: string;
}

export interface BookLookup {
  foreignId: string;
  title: string;
  authorKey: string;
  authorName: string;
  releaseDate: string | null;
  coverUrl: string;
  alreadyAdded?: boolean;
}

export interface AutoSearchResult {
  skipped?: string;
  checked: number;
  searched: number;
  grabbed: number;
  notFound: number;
  failed: number;
  titles: string[];
  errors: string[];
  finishedAt?: string;
}

export interface AutomationState {
  enabled: boolean;
  intervalMinutes: number;
  retryHours: number;
  batchSize: number;
  running: boolean;
  lastRunAt: string | null;
  lastResult: AutoSearchResult | null;
}

export interface Release {
  title: string;
  size: number;
  format: string;
  downloadUrl: string;
  guid: string;
  indexerId: number;
  indexerName: string;
  source?: string;
  language?: string;
}

export interface QueueItem {
  id: number;
  book_id: number | null;
  book_title: string;
  author_name: string | null;
  title: string;
  client_name?: string;
  client_type?: string;
  size: number;
  progress: number;
  status: 'queued' | 'downloading' | 'failed' | 'imported';
  format?: string;
  error?: string;
  cover_url?: string;
  added_at: string;
}

export interface HistoryItem {
  id: number;
  book_id: number | null;
  event_type: string;
  title: string;
  message: string;
  created_at: string;
}

export interface Indexer {
  id?: number;
  name: string;
  type: string;
  url: string;
  api_key?: string;
  categories?: string;
  enabled: boolean;
  priority?: number;
}

export interface DownloadClient {
  id?: number;
  name: string;
  type: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  category: string;
  url_base?: string;
  enabled: boolean;
}

export interface Settings {
  rootFolder: string;
  downloadsFolder: string;
  namingTemplate: string;
  preferredFormat: string;
  autoSearch: string;
  autoSearchInterval: string;
  autoSearchRetryHours: string;
  grabDelay: string;
  dataFolder?: string;
}

const BASE = '/api';

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  // The API is session-guarded; an expired cookie sends the browser to the
  // server-rendered sign-in page instead of rendering empty screens.
  if (res.status === 401) {
    window.location.href = '/login';
    throw new Error('Sign in to continue');
  }

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data as T;
}

const qs = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : '';
};

export const api = {
  health: () => request<{ name: string; version: string; counts: Record<string, number> }>('/health'),
  me: () => request<{ user: { id: number; email: string; username: string; role: string } }>('/auth/me'),

  authors: () => request<Author[]>('/authors'),
  lookupAuthors: (q: string) => request<AuthorLookup[]>(`/authors/lookup${qs({ q })}`),
  author: (id: number | string) => request<Author & { books: Book[] }>(`/authors/${id}`),
  addAuthor: (body: { foreignId: string; name: string; monitored: boolean; description?: string }) =>
    request<{ id: number; booksAdded: number; warning?: string }>('/authors', { method: 'POST', body: JSON.stringify(body) }),
  updateAuthor: (id: number, body: Record<string, unknown>) =>
    request<Author>(`/authors/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  refreshAuthor: (id: number) =>
    request<{ ok: boolean; added: number; key?: string; seriesGrouped?: number; seriesPending?: number; author: Author }>(
      `/authors/${id}/refresh`, { method: 'POST' }
    ),
  deleteAuthor: (id: number, deleteFiles: boolean) =>
    request<{ ok: boolean }>(`/authors/${id}${qs({ deleteFiles: String(deleteFiles) })}`, { method: 'DELETE' }),

  books: (params: { filter?: string; authorId?: number } = {}) => request<Book[]>(`/books${qs(params)}`),
  book: (id: number | string) => request<Book>(`/books/${id}`),
  lookupBooks: (q: string) => request<BookLookup[]>(`/books/lookup${qs({ q })}`),
  addBook: (body: {
    foreignId: string; title: string; authorKey?: string; authorName?: string;
    releaseDate?: string | null; coverUrl?: string; monitored?: boolean; searchNow?: boolean;
  }) => request<{ id: number; authorId: number; authorCreated: boolean; booksAdded: number; queued: QueueItem | null; warning?: string }>(
    '/books', { method: 'POST', body: JSON.stringify(body) }
  ),
  updateBook: (id: number, body: Record<string, unknown>) =>
    request<Book>(`/books/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  monitorBooks: (ids: number[], monitored: boolean) =>
    request<{ ids: number[]; monitored: boolean; updated: number }>(
      '/books/monitor', { method: 'POST', body: JSON.stringify({ ids, monitored }) }
    ),
  refreshBook: (id: number) => request<Book>(`/books/${id}/refresh`, { method: 'POST' }),
  deleteBookFile: (id: number) => request<{ ok: boolean }>(`/books/${id}/file`, { method: 'DELETE' }),
  releases: (id: number, q?: string) =>
    request<{ book: { id: number; title: string; author: string }; query: string; releases: Release[]; rejected: number; errors: { indexer: string; error: string }[] }>(
      `/books/${id}/releases${qs({ q }) }`
    ),
  grab: (body: { bookId: number; release: Release; clientId?: number }) =>
    request<QueueItem>('/releases/grab', { method: 'POST', body: JSON.stringify(body) }),

  queue: () => request<QueueItem[]>('/queue'),
  removeQueue: (id: number) => request<{ ok: boolean }>(`/queue/${id}`, { method: 'DELETE' }),
  history: () => request<HistoryItem[]>('/history'),
  calendar: () => request<{ start: string; end: string; days: { date: string; books: Book[] }[] }>('/calendar'),

  indexers: () => request<Indexer[]>('/indexers'),
  createIndexer: (body: Partial<Indexer>) => request<Indexer>('/indexers', { method: 'POST', body: JSON.stringify(body) }),
  updateIndexer: (id: number, body: Partial<Indexer>) => request<Indexer>(`/indexers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteIndexer: (id: number) => request<{ ok: boolean }>(`/indexers/${id}`, { method: 'DELETE' }),
  testIndexer: (body: Partial<Indexer> & { id?: number }) =>
    request<{ ok: boolean; message: string }>('/indexers/test', { method: 'POST', body: JSON.stringify(body) }),

  clients: () => request<DownloadClient[]>('/clients'),
  clientTypes: () => request<{ type: string; label: string }[]>('/client-types'),
  createClient: (body: Partial<DownloadClient>) => request<DownloadClient>('/clients', { method: 'POST', body: JSON.stringify(body) }),
  updateClient: (id: number, body: Partial<DownloadClient>) => request<DownloadClient>(`/clients/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteClient: (id: number) => request<{ ok: boolean }>(`/clients/${id}`, { method: 'DELETE' }),
  testClient: (body: Partial<DownloadClient> & { id?: number }) =>
    request<{ ok: boolean; message: string }>('/clients/test', { method: 'POST', body: JSON.stringify(body) }),

  automation: () => request<AutomationState>('/automation'),
  runAutoSearch: (limit = 5) =>
    request<AutoSearchResult>('/automation/search', { method: 'POST', body: JSON.stringify({ limit }) }),

  settings: () => request<Settings>('/settings'),
  updateSettings: (body: Partial<Settings>) => request<Settings>('/settings', { method: 'PUT', body: JSON.stringify(body) }),
  prune: () => request<{ removed: number }>('/system/prune', { method: 'POST' }),
};

export const bookFileUrl = (id: number) => `${BASE}/books/${id}/file`;

export function formatBytes(bytes = 0): string {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDate(value?: string | null): string {
  if (!value) return 'Unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function relativeTime(value?: string | null): string {
  if (!value) return '';
  const diff = Date.now() - new Date(value).getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export const yearOf = (date?: string | null) => (date ? date.slice(0, 4) : '');
