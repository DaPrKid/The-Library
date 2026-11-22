import { shouldRefreshCounts } from './refreshCounts.js';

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
  quality_profile_id?: number | null;
  root_folder_id?: number | null;
  release_profile_id?: number | null;
  monitor_policy?: 'all' | 'future' | 'missing' | 'none';
  metadata_profile_id?: number | null;
  last_refresh_at?: string | null;
  enrichment_status?: 'pending' | 'ready' | 'failed' | string;
}

export interface BookFile {
  id?: number;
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
  foreign_id?: string;
  release_date: string | null;
  overview?: string;
  cover_url?: string;
  series?: string | null;
  series_index?: string | null;
  series_by?: string | null;
  publisher?: string | null;
  page_count?: number | null;
  popularity?: number | null;
  isbn?: string | null;
  language?: string | null;
  metadata_locked?: number | boolean;
  monitored: boolean;
  status: 'wanted' | 'downloading' | 'available' | 'missing';
  hasFile: boolean;
  file: BookFile | null;
  files?: BookFile[];
  media_type?: 'ebook' | 'audiobook';
  quality_profile_id?: number | null;
  root_folder_id?: number | null;
  release_profile_id?: number | null;
  edition_key?: string | null;
  enrichment_status?: 'pending' | 'ready' | 'failed' | string;
  author_enrichment_status?: 'pending' | 'ready' | 'failed' | string;
  narrator?: string | null;
  duration?: string | null;
  tags?: { id: number; name: string }[];
  // Why the last automatic search grabbed nothing, when it did not.
  last_search_reason?: string | null;
  refreshWarning?: string;
  file_path?: string;
  file_size?: number;
  file_format?: string;
  file_added_at?: string;
}

export interface EditionChoice {
  sourceKey: string;
  title: string;
  publisher: string;
  year: string;
  publishDate?: string;
  pages: number | null;
  language: string;
  isbn: string;
  coverUrl: string;
  coverSource?: '' | 'edition' | 'isbn' | 'work';
  format?: string;
  narrator?: string;
  duration?: string;
}

export interface BookLookup {
  foreignId: string;
  title: string;
  authorKey: string;
  authorName: string;
  releaseDate: string | null;
  coverUrl: string;
  overview?: string;
  alreadyAdded?: boolean;
  audiobookAdded?: boolean;
}

export interface AutoSearchResult {
  skipped?: string;
  checked: number;
  searched: number;
  grabbed: number;
  notFound: number;
  failed: number;
  titles: string[];
  reasons?: string[];
  errors: string[];
  finishedAt?: string;
}

export interface AuthorRefreshResult {
  skipped?: string;
  checked: number;
  refreshed: number;
  added: number;
  failed: number;
  authors: string[];
  errors: string[];
  finishedAt?: string;
}

export interface AuthorRefreshState {
  enabled: boolean;
  intervalHours: number;
  batchSize: number;
  running: boolean;
  lastRunAt: string | null;
  lastResult: AuthorRefreshResult | null;
}

export interface AutomationState {
  enabled: boolean;
  intervalMinutes: number;
  retryHours: number;
  batchSize: number;
  running: boolean;
  lastRunAt: string | null;
  lastResult: AutoSearchResult | null;
  authorRefresh?: AuthorRefreshState;
}

export interface Release {
  title: string;
  size: number;
  format: string;
  downloadUrl: string;
  guid: string;
  indexerId: number;
  indexerName: string;
  // 'usenet' or 'torrent', so the release can be sent to a client that speaks it.
  protocol?: string;
  magnetUrl?: string;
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
  last_ok_at?: string | null;
  last_failed_at?: string | null;
  last_error?: string | null;
  fail_count?: number;
  quarantined_at?: string | null;
  quarantine_reason?: string | null;
  prowlarr_id?: number | null;
  categories_audiobook?: string;
  min_seeders?: number;
  max_age_days?: number;
  max_size_mb?: number;
  client_id?: number | null;
  rss_enabled?: boolean | number;
}

export interface QualityProfile {
  id: number;
  name: string;
  formats: string[];
  cutoff: string;
  upgrade_allowed: boolean;
  is_default: boolean;
  media_type?: 'ebook' | 'audiobook';
  details?: {
    releasePriority?: string;
    convertTo?: string;
    minScore?: number;
    qualities?: { name: string; enabled: boolean }[];
    scores?: { name: string; score: number }[];
  };
}

export interface MetadataProfile {
  id: number;
  name: string;
  min_pages: number;
  min_popularity: number;
  languages: string;
  skip_missing_date: boolean;
  skip_missing_isbn: boolean;
  skip_parts: boolean;
  skip_missing_asin?: boolean;
  skip_secondary?: boolean;
  skip_omnibus_without_id?: boolean;
  skip_all_omnibus?: boolean;
  must_not_contain?: string;
  allowed_formats: string;
  media_type: string;
}

export interface RootFolder {
  id: number;
  path: string;
  media_type: 'ebook' | 'audiobook';
  is_default: boolean;
}

export interface PathMapping {
  id: number;
  client_id: number | null;
  remote_path: string;
  local_path: string;
}

export interface NotificationTarget {
  id: number;
  name: string;
  type: string;
  url: string;
  token: string;
  events: string;
  enabled: boolean;
}

export interface NotificationType {
  type: string;
  label: string;
  fields: string[];
  hint: string;
}

export interface Edition {
  id: number;
  book_id: number;
  source_key: string;
  title: string;
  publisher: string;
  publish_date: string;
  page_count: number | null;
  isbn: string;
  language: string;
  cover_url: string;
}

export interface ManualCandidate {
  path: string;
  relative: string;
  format: string;
  size: number;
  guess: { title: string; author: string };
  identity?: { title: string; author: string; source: string; confidence: number; unmatched?: boolean; isbn?: string };
  proposal?: {
    foreignId: string;
    title: string;
    authorName: string;
    authorKey: string;
    coverUrl: string;
    confidence: number;
    high: boolean;
    edition?: EditionChoice | null;
  } | null;
  source?: 'library' | 'downloads';
  root?: string;
  mediaType?: string;
  ambiguous?: boolean;
  suggestions: { id: number; title: string; author: string; mediaType: string; hasFile: boolean; score: number }[];
}

export interface ManualImportListing {
  root: string;
  files: ManualCandidate[];
  books: { id: number; title: string; author_name: string; media_type: string }[];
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

export interface ReleaseProfile {
  id: number;
  name: string;
  required: string[];
  excluded: string[];
  preferred: string[];
  enabled: boolean;
  created_at: string;
}

export interface Settings {
  rootFolder: string;
  downloadsFolder: string;
  namingTemplate: string;
  importMode: string;
  preferredFormat: string;
  autoSearch: string;
  autoSearchInterval: string;
  autoSearchRetryHours: string;
  refreshIntervalHours: string;
  failedDownloadBlocklist: string;
  failedDownloadRedownload: string;
  failedDownloadLimit: string;
  rssSync: string;
  rssSyncInterval: string;
  cutoffFormat: string;
  notifyWebhook: string;
  notifyEmail: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPass: string;
  smtpFrom: string;
  kindleEmail: string;
  opdsToken: string;
  notifyOnGrab: string;
  notifyOnImport: string;
  notifyOnFailure: string;
  notifyOnUpgrade: string;
  backupFolder: string;
  backupKeep: string;
  backupIntervalHours: string;
  lastBackupAt?: string;
  prowlarrUrl: string;
  prowlarrApiKey: string;
  dataFolder?: string;
  calibreEnabled?: string;
  calibreUrl?: string;
  calibreUser?: string;
  calibrePassword?: string;
  calibreLibrary?: string;
  writeMetadata?: string;
  pathNotice?: string;
  pathNoticeSeen?: string;
  matchMode?: string;
  matchFilenameFallback?: string;
}

export interface ProwlarrStatus {
  configured: boolean;
  url: string;
  hasKey: boolean;
  synced: number;
  enabled: number;
}

export interface ProwlarrSyncResult {
  found: number;
  created: number;
  updated: number;
  disabled: number;
}

export interface BlockedRelease {
  id: number;
  guid: string;
  title: string;
  book_id: number | null;
  book_title: string;
  reason: string;
  created_at: string;
}

export interface ScanResult {
  scanned: number;
  adopted: number;
  created: number;
  skipped: number;
  unmatched: { path: string; reason: string }[];
  createdBooks: { id: number; title: string; author: string }[];
}

export interface OrganizeResult {
  moved: boolean;
  dryRun?: boolean;
  from: string;
  to: string;
}

export interface BackfillState {
  running: boolean;
  state?: 'idle' | 'running' | 'done' | 'cancelled' | 'failed';
  total: number;
  done: number;
  embedded: number;
  failed: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  cancelRequested?: boolean;
}

export interface DuplicateGroup {
  key: string;
  title: string;
  author: string;
  keepId: number;
  fileOnly?: boolean;
  books: { id: number; status: string; foreignId: string; hasFile: boolean; path: string | null; format: string | null }[];
}

export interface SeriesGap {
  name: string;
  author: string;
  total: number;
  owned: number;
  missing: number[];
  books: { id: number; title: string; index: string; hasFile: boolean; monitored: boolean; status: string }[];
}

export interface MatchCandidate {
  foreignId: string;
  title: string;
  authorName: string;
  releaseDate: string | null;
  coverUrl: string;
  current?: boolean;
}

export interface BackupReport {
  running: boolean;
  lastError: string | null;
  lastRunAt: string | null;
  folder: string;
  keep: number;
  intervalHours: number;
  lastBackupAt: string | null;
  files: { name: string; path: string; size: number; modifiedAt: string }[];
  safety: string[];
}

export interface BackupCheck {
  file: string;
  ok: boolean;
  size: number;
  modifiedAt: string;
  books?: number;
  error?: string;
}

export interface RestoreResult {
  ok: boolean;
  file: string;
  books: number;
  safety: string;
  size: number;
}

export interface ApiToken {
  id: number;
  name: string;
  scope: 'read' | 'full';
  created_at: string;
  last_used_at: string | null;
}

export interface SystemStatus {
  version: string;
  database: { path: string; size: number };
  disk: { free: number; total: number } | null;
  library: { authors: number; books: number; catalogue?: number; files: number; blocklisted: number };
  queue: { active: number; failed: number; stuck: number };
  recentProblems: { event_type: string; title: string; message: string; created_at: string }[];
  backfill: BackfillState;
  busy?: string | null;
  lastBackupAt?: string | null;
  opds: { enabled: boolean };
  cutoffFormat: string;
  issues?: { level: 'error' | 'warning'; source: string; message: string }[];
  persistence?: {
    ok: boolean;
    inDocker: boolean;
    data: { path: string; writable: boolean; mounted: boolean };
    library: { path: string; writable: boolean; mounted: boolean };
    downloads: { path: string; writable: boolean; mounted: boolean };
    database: string;
  };
}

export interface UserAccount {
  id: number;
  email: string;
  username: string;
  role: string;
  created_at?: string;
}

export interface ImportSource {
  id: number;
  name: string;
  url: string;
  kind: 'csv' | 'rss';
  enabled: number;
  interval_hours: number;
  monitored: number;
  last_run_at: string | null;
  last_error: string | null;
  last_added: number;
}

export interface ImportListRecord {
  line: number;
  title: string;
  author: string;
  isbn: string;
  shelf: string;
}

export interface ImportListPreviewItem extends ImportListRecord {
  status: 'new' | 'in-library';
  bookId?: number;
  matchedTitle?: string;
}

export interface ImportListPreview {
  source: string;
  items: ImportListPreviewItem[];
  summary: { rows: number; inLibrary: number; newBooks: number };
}

export interface ImportListResult {
  added: number;
  skipped: number;
  failed: number;
  truncated: boolean;
  items: (ImportListRecord & {
    status: string;
    bookId?: number;
    matchedTitle?: string;
    error?: string;
  })[];
}

const BASE = '/api';

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  if (shouldRefreshCounts(options.method, res.ok)) {
    window.dispatchEvent(new Event('shelfarr:library-changed'));
  }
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
  health: () => request<{
    name: string;
    version: string;
    counts: Record<string, number>;
    persistence?: { data?: { path?: string; writable?: boolean } };
  }>('/health'),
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
  searchAuthor: (id: number) =>
    request<{ checked: number; grabbed: number; errors: string[] }>(`/authors/${id}/search`, { method: 'POST' }),
  deleteAuthor: (id: number, deleteFiles: boolean) =>
    request<{ ok: boolean }>(`/authors/${id}${qs({ deleteFiles: String(deleteFiles) })}`, { method: 'DELETE' }),

  books: (params: { filter?: string; authorId?: number } = {}) => request<Book[]>(`/books${qs(params)}`),
  book: (id: number | string) => request<Book>(`/books/${id}`),
  lookupBooks: (q: string) => request<BookLookup[]>(`/books/lookup${qs({ q })}`),
  workEditions: (work: string) => request<EditionChoice[]>(`/books/editions${qs({ work })}`),
  bookSeries: (id: number) => request<{ series: string; seriesBy?: string; books: Book[] }>(`/books/${id}/series`),
  rematchBook: (id: number, body: Record<string, unknown>) => request<Book>(`/books/${id}/rematch`, { method: 'POST', body: JSON.stringify(body) }),
  tags: () => request<{ id: number; name: string }[]>('/tags'),
  createTag: (name: string) => request<{ id: number; name: string }>('/tags', { method: 'POST', body: JSON.stringify({ name }) }),
  deleteTag: (id: number) => request<{ ok: boolean }>(`/tags/${id}`, { method: 'DELETE' }),
  setEntityTags: (entity: string, id: number, tagIds: number[]) =>
    request<{ id: number; name: string }[]>(`/tags/${entity}/${id}`, { method: 'PUT', body: JSON.stringify({ tagIds }) }),
  entityTags: (entity: string, id: number) => request<{ id: number; name: string }[]>(`/tags/${entity}/${id}`),
  metadataProfiles: () => request<MetadataProfile[]>('/metadata-profiles'),
  createMetadataProfile: (body: Record<string, unknown>) => request<MetadataProfile>('/metadata-profiles', { method: 'POST', body: JSON.stringify(body) }),
  updateMetadataProfile: (id: number, body: Record<string, unknown>) => request<MetadataProfile>(`/metadata-profiles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteMetadataProfile: (id: number) => request<{ ok: boolean }>(`/metadata-profiles/${id}`, { method: 'DELETE' }),
  testCalibre: () => request<{ ok: boolean; message: string }>('/calibre/test', { method: 'POST', body: '{}' }),
  addBook: (body: {
    foreignId: string; title: string; authorKey?: string; authorName?: string;
    releaseDate?: string | null; coverUrl?: string; overview?: string; monitored?: boolean; searchNow?: boolean;
    mediaType?: 'ebook' | 'audiobook';
    qualityProfileId?: number | null;
    edition?: EditionChoice | null;
  }) => request<{ id: number; authorId: number; authorCreated: boolean; booksAdded: number; queued: QueueItem | null; warning?: string; pending?: boolean }>(
    '/books', { method: 'POST', body: JSON.stringify(body) }
  ),
  updateBook: (id: number, body: Record<string, unknown>) =>
    request<Book>(`/books/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  monitorBooks: (ids: number[], monitored: boolean) =>
    request<{ ids: number[]; monitored: boolean; updated: number }>(
      '/books/monitor', { method: 'POST', body: JSON.stringify({ ids, monitored }) }
    ),
  refreshBook: (id: number) => request<Book>(`/books/${id}/refresh`, { method: 'POST' }),
  embedBook: (id: number) => request<{ embedded: boolean; reason?: string }>(`/books/${id}/embed`, { method: 'POST' }),
  deleteBookFile: (id: number) => request<{ ok: boolean }>(`/books/${id}/file`, { method: 'DELETE' }),
  deleteBook: (id: number, deleteFiles = false) =>
    request<{ ok: boolean }>(`/books/${id}${qs({ deleteFiles: String(deleteFiles) })}`, { method: 'DELETE' }),
  releases: (id: number, q?: string, signal?: AbortSignal) =>
    request<{
      book: { id: number; title: string; author: string };
      query: string;
      releases: Release[];
      rejected: number;
      rejections?: { title: string; indexer: string; reason: string }[];
      releaseProfiles?: { id: number; name: string }[];
      profile?: { id: number; name: string } | null;
      errors: { indexer: string; error: string }[];
    }>(
      `/books/${id}/releases${qs({ q })}`,
      signal ? { signal } : {}
    ),
  grab: (body: { bookId: number; release: Release; clientId?: number }) =>
    request<QueueItem>('/releases/grab', { method: 'POST', body: JSON.stringify(body) }),

  queue: () => request<QueueItem[]>('/queue'),
  removeQueue: (id: number, blocklist = false) =>
    request<{ ok: boolean }>(`/queue/${id}${blocklist ? '?blocklist=true' : ''}`, { method: 'DELETE' }),
  blocklist: () => request<BlockedRelease[]>('/blocklist'),
  unblock: (id: number) => request<{ ok: boolean }>(`/blocklist/${id}`, { method: 'DELETE' }),
  organizeBook: (id: number, dryRun = false) =>
    request<OrganizeResult>(`/books/${id}/organize`, { method: 'POST', body: JSON.stringify({ dryRun }) }),
  organizeAll: () =>
    request<{ checked: number; moved: number; failed: { bookId: number; error: string }[] }>(
      '/library/organize', { method: 'POST' }
    ),
  scanLibrary: (createMissing = false) =>
    request<ScanResult>('/library/scan', { method: 'POST', body: JSON.stringify({ createMissing }) }),
  backfill: () => request<BackfillState>('/library/backfill', { method: 'POST' }),
  backfillState: () => request<BackfillState>('/library/backfill'),
  cancelBackfill: () => request<BackfillState>('/library/backfill/cancel', { method: 'POST' }),
  duplicates: () => request<DuplicateGroup[]>('/library/duplicates'),
  seriesGaps: () => request<SeriesGap[]>('/library/series'),
  searchSeries: (name: string, author: string) =>
    request<{ series: string; checked: number; grabbed: number; notFound: number; errors: string[] }>(
      '/library/series/search', { method: 'POST', body: JSON.stringify({ name, author }) }
    ),
  matchCandidates: (id: number, q?: string) =>
    request<MatchCandidate[]>(`/books/${id}/matches${qs({ q }) }`),
  matchBook: (id: number, foreignId: string) =>
    request<Book>(`/books/${id}/match`, { method: 'POST', body: JSON.stringify({ foreignId }) }),
  backups: () => request<BackupReport>('/system/backups'),
  runBackup: () => request<{ ok?: boolean; skipped?: string; file?: string; size?: number; removed?: string[] }>(
    '/system/backups/run', { method: 'POST' }
  ),
  verifyBackup: (file: string) =>
    request<BackupCheck>('/system/backups/verify', { method: 'POST', body: JSON.stringify({ file }) }),
  restoreBackup: (file: string) =>
    request<RestoreResult>('/system/backups/restore', { method: 'POST', body: JSON.stringify({ file }) }),
  tokens: () => request<ApiToken[]>('/system/tokens'),
  createToken: (name: string, scope: string) =>
    request<{ token: string; name: string; scope: string }>('/system/tokens', {
      method: 'POST', body: JSON.stringify({ name, scope }),
    }),
  deleteToken: (id: number) => request<{ ok: boolean }>(`/system/tokens/${id}`, { method: 'DELETE' }),
  testNotification: () =>
    request<{ ok: boolean; results: Record<string, string> }>('/system/notify-test', { method: 'POST' }),
  systemStatus: () => request<SystemStatus>('/system/status'),
  pathCheck: (target: string) =>
    request<{ path: string; exists: boolean; writable: boolean }>(`/system/path-check${qs({ path: target })}`),
  apiKey: () => request<{ key: string; envKey: boolean }>('/system/api-key'),
  rotateApiKey: () => request<{ key: string; envKey: boolean }>('/system/api-key', { method: 'POST' }),
  opdsToken: (clear = false) =>
    request<{ token: string }>('/system/opds-token', { method: 'POST', body: JSON.stringify({ clear }) }),
  sendToKindle: (id: number) =>
    request<{ ok: boolean; to: string; file: string }>(`/books/${id}/send-to-kindle`, { method: 'POST' }),
  users: () => request<UserAccount[]>('/users'),
  createUser: (body: { email: string; username: string; password: string; role: string }) =>
    request<UserAccount>('/users', { method: 'POST', body: JSON.stringify(body) }),
  deleteUser: (id: number) => request<{ ok: boolean }>(`/users/${id}`, { method: 'DELETE' }),
  resetPassword: (id: number, password: string) =>
    request<{ ok: boolean }>(`/users/${id}/password`, { method: 'PUT', body: JSON.stringify({ password }) }),
  history: () => request<HistoryItem[]>('/history'),
  calendar: () => request<{ start: string; end: string; days: { date: string; books: Book[] }[] }>('/calendar'),

  indexers: () => request<Indexer[]>('/indexers'),
  createIndexer: (body: Partial<Indexer>) => request<Indexer>('/indexers', { method: 'POST', body: JSON.stringify(body) }),
  updateIndexer: (id: number, body: Partial<Indexer>) => request<Indexer>(`/indexers/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteIndexer: (id: number) => request<{ ok: boolean }>(`/indexers/${id}`, { method: 'DELETE' }),
  testIndexer: (body: Partial<Indexer> & { id?: number }) =>
    request<{ ok: boolean; message: string }>('/indexers/test', { method: 'POST', body: JSON.stringify(body) }),

  prowlarr: () => request<ProwlarrStatus>('/prowlarr'),
  syncProwlarr: () => request<ProwlarrSyncResult>('/prowlarr/sync', { method: 'POST' }),

  qualityProfiles: () => request<QualityProfile[]>('/quality-profiles'),
  createProfile: (body: { name: string; formats: string[]; cutoff: string; upgradeAllowed?: boolean; isDefault?: boolean }) =>
    request<QualityProfile>('/quality-profiles', { method: 'POST', body: JSON.stringify(body) }),
  updateProfile: (id: number, body: { name?: string; formats?: string[]; cutoff?: string; upgradeAllowed?: boolean; isDefault?: boolean; details?: QualityProfile['details'] }) =>
    request<QualityProfile>(`/quality-profiles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  customFormats: () => request<{ id: number; name: string; media_type: string; conditions: { type: string; pattern: string }[] }[]>('/custom-formats'),
  createCustomFormat: (body: { name: string; mediaType?: string; conditions?: { type: string; pattern: string }[] }) =>
    request<{ id: number; name: string }>('/custom-formats', { method: 'POST', body: JSON.stringify(body) }),
  updateCustomFormat: (id: number, body: { name: string; mediaType?: string; conditions?: { type: string; pattern: string }[] }) =>
    request<{ id: number; name: string }>(`/custom-formats/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteCustomFormat: (id: number) => request<{ ok: boolean }>(`/custom-formats/${id}`, { method: 'DELETE' }),
  deleteProfile: (id: number) => request<{ ok: boolean }>(`/quality-profiles/${id}`, { method: 'DELETE' }),

  releaseProfiles: () => request<ReleaseProfile[]>('/release-profiles'),
  createReleaseProfile: (body: { name: string; required?: string[]; excluded?: string[]; preferred?: string[]; enabled?: boolean }) =>
    request<ReleaseProfile>('/release-profiles', { method: 'POST', body: JSON.stringify(body) }),
  updateReleaseProfile: (id: number, body: { name?: string; required?: string[]; excluded?: string[]; preferred?: string[]; enabled?: boolean }) =>
    request<ReleaseProfile>(`/release-profiles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteReleaseProfile: (id: number) => request<{ ok: boolean }>(`/release-profiles/${id}`, { method: 'DELETE' }),

  rootFolders: () => request<RootFolder[]>('/root-folders'),
  createRootFolder: (body: { path: string; mediaType?: 'ebook' | 'audiobook'; isDefault?: boolean }) =>
    request<RootFolder>('/root-folders', { method: 'POST', body: JSON.stringify(body) }),
  updateRootFolder: (id: number, body: { path?: string; mediaType?: 'ebook' | 'audiobook'; isDefault?: boolean }) =>
    request<RootFolder>(`/root-folders/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteRootFolder: (id: number) => request<{ ok: boolean }>(`/root-folders/${id}`, { method: 'DELETE' }),

  pathMappings: () => request<PathMapping[]>('/path-mappings'),
  createPathMapping: (body: { clientId?: number | null; remotePath: string; localPath: string }) =>
    request<PathMapping>('/path-mappings', { method: 'POST', body: JSON.stringify(body) }),
  updatePathMapping: (id: number, body: { clientId?: number | null; remotePath?: string; localPath?: string }) =>
    request<PathMapping>(`/path-mappings/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deletePathMapping: (id: number) => request<{ ok: boolean }>(`/path-mappings/${id}`, { method: 'DELETE' }),

  notificationTypes: () => request<NotificationType[]>('/notification-types'),
  notificationTargets: () => request<NotificationTarget[]>('/notification-targets'),
  createNotificationTarget: (body: Partial<NotificationTarget>) =>
    request<NotificationTarget>('/notification-targets', { method: 'POST', body: JSON.stringify(body) }),
  updateNotificationTarget: (id: number, body: Partial<NotificationTarget>) =>
    request<NotificationTarget>(`/notification-targets/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteNotificationTarget: (id: number) => request<{ ok: boolean }>(`/notification-targets/${id}`, { method: 'DELETE' }),
  testNotificationTarget: (id?: number) =>
    request<{ ok: boolean; results: { name: string; ok: boolean; error?: string }[] }>(
      '/notification-targets/test', { method: 'POST', body: JSON.stringify({ id }) }
    ),

  manualImport: () => request<ManualImportListing>('/manual-import'),
  applyManualImport: (path: string, bookId: number) =>
    request<{ ok: boolean; path: string; format: string; replaced: boolean }>('/manual-import', {
      method: 'POST', body: JSON.stringify({ path, bookId }),
    }),
  adoptOnDisk: (body: { path: string; title?: string; authorName?: string; authorKey?: string; foreignId?: string; edition?: EditionChoice | null }) =>
    request<{ ok: boolean; bookId: number; title: string; author: string }>('/manual-import/new', {
      method: 'POST', body: JSON.stringify(body),
    }),

  editions: (id: number, refresh = false) =>
    request<{ book: Book; editions: Edition[]; warning?: string | null }>(`/books/${id}/editions${refresh ? '?refresh=1' : ''}`),
  pinEdition: (id: number, sourceKey: string) =>
    request<{ book: Book; edition: Edition }>(`/books/${id}/edition`, { method: 'POST', body: JSON.stringify({ sourceKey }) }),

  clients: () => request<DownloadClient[]>('/clients'),
  clientTypes: () => request<{ type: string; label: string; protocol?: string }[]>('/client-types'),
  createClient: (body: Partial<DownloadClient>) => request<DownloadClient>('/clients', { method: 'POST', body: JSON.stringify(body) }),
  updateClient: (id: number, body: Partial<DownloadClient>) => request<DownloadClient>(`/clients/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteClient: (id: number) => request<{ ok: boolean }>(`/clients/${id}`, { method: 'DELETE' }),
  testClient: (body: Partial<DownloadClient> & { id?: number }) =>
    request<{ ok: boolean; message: string }>('/clients/test', { method: 'POST', body: JSON.stringify(body) }),

  automation: () => request<AutomationState>('/automation'),
  runAutoSearch: (limit = 5) =>
    request<AutoSearchResult>('/automation/search', { method: 'POST', body: JSON.stringify({ limit }) }),
  runAuthorRefresh: () => request<AuthorRefreshResult>('/automation/refresh-authors', { method: 'POST' }),
  runRssSync: () => request<{ checked: number; grabbed: number; matched: number; skipped?: string; titles: string[] }>(
    '/automation/rss', { method: 'POST' }
  ),

  previewImportList: (csv: string) =>
    request<ImportListPreview>('/import-lists/preview', { method: 'POST', body: JSON.stringify({ csv }) }),
  applyImportList: (records: ImportListRecord[], monitor = true) =>
    request<ImportListResult>('/import-lists/apply', { method: 'POST', body: JSON.stringify({ records, monitor }) }),
  importSources: () => request<ImportSource[]>('/import-lists'),
  createImportSource: (body: { name: string; url: string; kind: 'csv' | 'rss'; intervalHours?: number; monitored?: boolean }) =>
    request<ImportSource>('/import-lists', { method: 'POST', body: JSON.stringify(body) }),
  deleteImportSource: (id: number) => request<{ ok: boolean }>(`/import-lists/${id}`, { method: 'DELETE' }),
  syncImportSource: (id: number) => request<ImportListResult>(`/import-lists/${id}/sync`, { method: 'POST' }),

  settings: () => request<Settings>('/settings'),
  updateSettings: (body: Partial<Settings>) => request<Settings>('/settings', { method: 'PUT', body: JSON.stringify(body) }),
  prune: () => request<{ removed: number }>('/system/prune', { method: 'POST' }),
};

export const bookFileUrl = (id: number, fileId?: number) =>
  `${BASE}/books/${id}/file${fileId ? `?fileId=${fileId}` : ''}`;
export const systemBackupUrl = `${BASE}/system/backup`;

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

export const yearOf = (date?: string | null) => (date ? String(date).slice(0, 4) : '');
export { cardLine } from './cardLine.js';
