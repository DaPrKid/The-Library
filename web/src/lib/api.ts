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
  /** Monitored books that are still missing a file. */
  missing_count?: number;
  quality_profile_id?: number | null;
  root_folder_id?: number | null;
  release_profile_id?: number | null;
  monitor_policy?: 'all' | 'future' | 'missing' | 'none';
  last_refresh_at?: string | null;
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
  sort_title?: string;
  release_date: string | null;
  overview?: string;
  cover_url?: string;
  // The remote jacket, when cover_url points at the local cache instead.
  cover_source_url?: string;
  cover_local?: string | null;
  series?: string | null;
  series_index?: string | null;
  publisher?: string | null;
  page_count?: number | null;
  isbn?: string | null;
  language?: string | null;
  tags?: string[];
  read_status?: 'unread' | 'reading' | 'read';
  rating?: number | null;
  notes?: string | null;
  metadata_locked?: number | boolean;
  monitored: boolean;
  status: 'wanted' | 'downloading' | 'available' | 'missing';
  /** When the book row was created, for sorting the shelf by "Added". */
  added_at?: string;
  hasFile: boolean;
  file: BookFile | null;
  files?: BookFile[];
  media_type?: 'ebook' | 'audiobook';
  quality_profile_id?: number | null;
  root_folder_id?: number | null;
  release_profile_id?: number | null;
  edition_key?: string | null;
  // Why the last automatic search grabbed nothing, when it did not.
  last_search_reason?: string | null;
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
  /** Which kind of indexer answered: prowlarr, newznab, torznab, gutenberg. */
  indexerType?: string;
  seeders?: number;
  leechers?: number;
  /** How often an indexer says the release was taken; usenet has no peers. */
  grabs?: number;
  quality?: string;
  pubDate?: string | null;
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
  revision_id?: number | null;
  created_at: string;
}

export type ReadStatus = 'unread' | 'reading' | 'read';

export interface BookRevision {
  id: number;
  bookId: number;
  createdAt: string;
  summary: string;
  kind: string;
  changed: string[];
  files: number;
  canRestore: boolean;
}

export interface MetadataOptions {
  authors: string[];
  series: string[];
  tags: string[];
  publishers: string[];
  languages: string[];
}

export interface CoverCandidate {
  url: string;
  source: string;
  label: string;
}

export interface CoverSearchResult {
  query: string;
  results: CoverCandidate[];
  errors: string[];
}

export interface UploadCoverResult {
  ok: boolean;
  cover_local: string;
  coverUrl: string;
  size: number;
  revisionId: number;
  book: Book;
}

export interface BatchBooksResult {
  ok: boolean;
  ids: number[];
  updated: number;
  refreshed?: number;
  rewritten: number;
  embedded: number;
  converted: number;
  skipped: number;
  failed: number;
  errors: string[];
}

export interface MergeDuplicatesResult {
  ok: boolean;
  keepId: number;
  merged: number;
  movedFiles: number;
  deletedFiles: number;
  leftOnDisk: number;
}

export interface ConversionTools {
  calibre: boolean;
  outputs: string[];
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
}

export interface QualityProfile {
  id: number;
  name: string;
  formats: string[];
  cutoff: string;
  upgrade_allowed: boolean;
  is_default: boolean;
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

/** A work Open Library matched to a filename, offered as an import target. */
export interface ManualMatch {
  foreignId: string;
  title: string;
  author: string;
  authorKey: string;
  year: string;
  coverUrl: string;
  score: number;
}

export interface ManualCandidate {
  path: string;
  /** Every track, when the candidate is an audiobook folder. */
  paths?: string[];
  folder?: boolean;
  fileCount?: number;
  relative: string;
  format: string;
  size: number;
  guess: { title: string; author: string; isbn?: string };
  suggestions: { id: number; title: string; author: string; mediaType: string; hasFile: boolean; score: number }[];
  matches: ManualMatch[];
  /** Why the Open Library lookup failed, when it did — not the same as "no match". */
  lookupError?: string | null;
  /** Beyond this screen's lookup budget, so Open Library was not asked yet. */
  lookupPending?: boolean;
  /** The target the screen preselects, and whether it is safe enough to bulk import. */
  target?: ManualImportTarget | null;
  confident?: boolean;
}

/** Either an existing book, or an Open Library work to create one from. */
export type ManualImportTarget = {
  bookId?: number;
  work?: { foreignId: string; title: string; author: string; authorKey?: string; year?: string };
};

export interface ManualImportListing {
  root: string;
  files: ManualCandidate[];
  books: { id: number; title: string; author_name: string; media_type: string }[];
  /** The downloads folder holds more files than one screen walks. */
  truncated?: boolean;
  /** More distinct filenames than one screen asks Open Library about. */
  lookupLimited?: boolean;
}

export interface ManualBulkResult {
  imported: number;
  failed: number;
  results: { path: string; ok: boolean; error?: string; bookId?: number; target?: string; files?: number }[];
}

export interface SeriesRepairResult {
  skipped?: string;
  /** Authors covered in this pass. */
  authors?: number;
  checked: number;
  updated: number;
  failed: number;
  remaining: number;
}

export interface RefreshAllState {
  running: boolean;
  state?: 'idle' | 'running' | 'done' | 'cancelled' | 'failed';
  total: number;
  done: number;
  updated: number;
  failed: number;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  cancelRequested?: boolean;
  skipped?: string;
}

export interface ReviewFile {
  id: number;
  path: string;
  relative: string;
  size: number;
  format: string;
  discovered_at: string;
  // Why automatic import refused this file, when it tried and failed.
  auto_error?: string | null;
  guess: { title: string; author: string };
}

export interface ReviewListing {
  files: ReviewFile[];
  count: number;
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
  autoImportDownloads: string;
  preferredFormat: string;
  autoSearch: string;
  autoSearchInterval: string;
  autoSearchRetryHours: string;
  refreshIntervalHours: string;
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
  googleBooksKey: string;
  hardcoverApiKey: string;
  dataFolder?: string;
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

export interface ConversionFile {
  bookId: number;
  fileId: number;
  title: string;
  author: string;
  format: string;
  name: string;
  size: number;
  targets: string[];
}

export interface ConversionOverview {
  formats: Record<string, number>;
  files: ConversionFile[];
  /** Recent conversions and metadata jobs from the history. */
  recent: HistoryItem[];
}

/** One metadata source the editor can search, and whether it has its key. */
export interface MetadataSourceInfo {
  id: string;
  label: string;
  enabled: boolean;
  hint: string;
  /** Identifier kinds this source can search: isbn10, isbn13, asin, goodreads. */
  identifiers?: string[];
}

/** The identifier the server recognised in the editor search box. */
export interface MetadataIdentifier {
  type: 'isbn10' | 'isbn13' | 'asin' | 'goodreads';
  value: string;
  label: string;
}

/** One candidate book returned by a metadata source, with every field. */
export interface MetadataCandidate {
  source: string;
  sourceLabel: string;
  foreignId: string;
  title: string;
  authorName: string;
  authorKey?: string;
  releaseDate: string | null;
  coverUrl: string;
  overview: string;
  series: string;
  seriesIndex: string;
  publisher: string;
  pageCount: number | null;
  isbn: string;
  language: string;
  tags: string[];
  current?: boolean;
}

export interface MetadataSearchResponse {
  query: string;
  identifier?: MetadataIdentifier | null;
  terms?: { title: string; author: string; isbn: string; asin: string; goodreadsId: string };
  sources: MetadataSourceInfo[];
  /** Enabled sources that cannot use this identifier, so they were not called. */
  skipped?: { source: string; label: string; reason: string }[];
  results: MetadataCandidate[];
  errors: { source: string; label: string; error: string }[];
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
  /** Plain-language warnings about where the copy lands and what is inside it. */
  warnings?: string[];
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

export type TokenScope = 'read' | 'full' | 'search:read' | 'requests:write' | 'search:read,requests:write';

export interface ApiToken {
  id: number;
  name: string;
  scope: TokenScope;
  /** The secret itself, so Settings can show it again. Null only for keys made before it was saved. */
  token?: string | null;
  created_at: string;
  last_used_at: string | null;
}

export interface SystemStatus {
  version: string;
  database: { path: string; size: number };
  disk: { free: number; total: number } | null;
  library: { authors: number; books: number; files: number; blocklisted: number };
  queue: { active: number; failed: number; stuck: number };
  recentProblems: { event_type: string; title: string; message: string; created_at: string }[];
  backfill: BackfillState;
  busy?: string | null;
  lastBackupAt?: string | null;
  opds: { enabled: boolean };
  cutoffFormat: string;
}

export interface UserAccount {
  id: number;
  email: string;
  username: string;
  role: string;
  created_at?: string;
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
  /** Books still waiting for a description, cover or series lookup. */
  metadataStatus: () =>
    request<{ pending: number; running: boolean; filled: number; failed: number; seriesPending?: number }>(
      '/metadata/status'),
  me: () => request<{ user: { id: number; email: string; username: string; role: string } }>('/auth/me'),

  authors: () => request<Author[]>('/authors'),
  lookupAuthors: (q: string) => request<AuthorLookup[]>(`/authors/lookup${qs({ q })}`),
  author: (id: number | string) =>
    request<Author & { books: Book[]; series: SeriesGap[] }>(`/authors/${id}`),
  addAuthor: (body: {
    foreignId: string; name: string; monitored: boolean; description?: string;
    monitorPolicy?: string; qualityProfileId?: number | null; rootFolderId?: number | null; releaseProfileId?: number | null;
  }) =>
    request<{
      id: number; booksAdded: number; warning?: string;
      /** The author is saved; the bibliography is still importing. */
      pending?: boolean;
    }>('/authors', { method: 'POST', body: JSON.stringify(body) }),
  updateAuthor: (id: number, body: Record<string, unknown>) =>
    request<Author>(`/authors/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  refreshAuthor: (id: number) =>
    request<{ ok: boolean; added: number; key?: string; seriesGrouped?: number; seriesPending?: number; author: Author }>(
      `/authors/${id}/refresh`, { method: 'POST' }
    ),
  searchAuthor: (id: number, limit = 50) =>
    request<AutoSearchResult>(`/authors/${id}/search`, { method: 'POST', body: JSON.stringify({ limit }) }),
  deleteAuthor: (id: number, deleteFiles: boolean) =>
    request<{ ok: boolean }>(`/authors/${id}${qs({ deleteFiles: String(deleteFiles) })}`, { method: 'DELETE' }),

  books: (params: { filter?: string; authorId?: number } = {}) => request<Book[]>(`/books${qs(params)}`),
  book: (id: number | string) => request<Book>(`/books/${id}`),
  lookupBooks: (q: string) => request<BookLookup[]>(`/books/lookup${qs({ q })}`),
  addBook: (body: {
    foreignId: string; title: string; authorKey?: string; authorName?: string;
    releaseDate?: string | null; coverUrl?: string; monitored?: boolean; searchNow?: boolean;
    mediaType?: 'ebook' | 'audiobook'; qualityProfileId?: number | null;
    rootFolderId?: number | null; releaseProfileId?: number | null;
  }) => request<{
    id: number; authorId: number; authorCreated: boolean; booksAdded: number;
    queued: QueueItem | null; warning?: string;
    /** The row is saved; metadata and the first search are still running. */
    pending?: boolean;
  }>(
    '/books', { method: 'POST', body: JSON.stringify(body) }
  ),
  updateBook: (id: number, body: Record<string, unknown>) =>
    request<Book>(`/books/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  bookRevisions: (id: number, limit = 20) =>
    request<BookRevision[]>(`/books/${id}/revisions${qs({ limit })}`),
  restoreRevision: (id: number, revisionId: number) =>
    request<{ ok: boolean; bookId: number; restoredFrom: number; undoRevisionId: number; book: Book }>(
      `/books/${id}/revisions/${revisionId}/restore`, { method: 'POST' }
    ),
  batchEditBooks: (body: {
    ids: number[]; fields?: Record<string, unknown>; tagsMode?: 'replace' | 'add';
    rewrite?: boolean; refresh?: boolean; convert?: string;
  }) => request<BatchBooksResult>('/books/batch', { method: 'POST', body: JSON.stringify(body) }),
  monitorBooks: (ids: number[], monitored: boolean) =>
    request<{ ids: number[]; monitored: boolean; updated: number }>(
      '/books/monitor', { method: 'POST', body: JSON.stringify({ ids, monitored }) }
    ),
  removeBooks: (ids: number[], deleteFiles = false) =>
    request<{ ok: boolean; removed: number }>('/books/remove', {
      method: 'POST', body: JSON.stringify({ ids, deleteFiles }),
    }),
  refreshBook: (id: number) => request<Book>(`/books/${id}/refresh`, { method: 'POST' }),
  deleteBookFile: (id: number, fileId?: number) =>
    request<{ ok: boolean }>(`/books/${id}/file${fileId ? `?fileId=${fileId}` : ''}`, { method: 'DELETE' }),
  convertTargets: (id: number) =>
    request<{ fileId: number; format: string; targets: string[] }[]>(`/books/${id}/convert`),
  convertBook: (id: number, fileId: number, format: string) =>
    request<{ ok: boolean; from: string; format: string; fileId: number; path: string; size: number; name: string }>(
      `/books/${id}/convert`, { method: 'POST', body: JSON.stringify({ fileId, format }) }
    ),
  conversionTools: () => request<ConversionTools>('/library/conversion-tools'),
  deleteBook: (id: number, deleteFiles = false) =>
    request<{ ok: boolean }>(`/books/${id}${qs({ deleteFiles: String(deleteFiles) })}`, { method: 'DELETE' }),
  releases: (id: number, q?: string) =>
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
      `/books/${id}/releases${qs({ q }) }`
    ),
  grab: (body: { bookId: number; release: Release; clientId?: number }) =>
    request<QueueItem>('/releases/grab', { method: 'POST', body: JSON.stringify(body) }),

  queue: () => request<QueueItem[]>('/queue'),
  removeQueue: (id: number, blocklist = false) =>
    request<{ ok: boolean }>(`/queue/${id}${blocklist ? '?blocklist=true' : ''}`, { method: 'DELETE' }),
  retryQueue: (id: number) =>
    request<{ ok: boolean; result: AutoSearchResult | null }>(`/queue/${id}/retry`, { method: 'POST' }),
  blocklist: () => request<BlockedRelease[]>('/blocklist'),
  unblock: (id: number) => request<{ ok: boolean }>(`/blocklist/${id}`, { method: 'DELETE' }),
  organizeBook: (id: number) => request<OrganizeResult>(`/books/${id}/organize`, { method: 'POST' }),
  organizeAll: () =>
    request<{ checked: number; moved: number; failed: { bookId: number; error: string }[] }>(
      '/library/organize', { method: 'POST' }
    ),
  scanLibrary: (createMissing = false) =>
    request<ScanResult>('/library/scan', { method: 'POST', body: JSON.stringify({ createMissing }) }),
  conversions: () => request<ConversionOverview>('/library/conversions'),
  backfill: () => request<BackfillState>('/library/backfill', { method: 'POST' }),
  backfillState: () => request<BackfillState>('/library/backfill'),
  cancelBackfill: () => request<BackfillState>('/library/backfill/cancel', { method: 'POST' }),
  duplicates: () => request<DuplicateGroup[]>('/library/duplicates'),
  mergeDuplicates: (body: {
    keepId: number; mergeIds: number[]; fillMissing?: boolean;
    keepExtraFiles?: boolean; deleteFiles?: boolean;
  }) => request<MergeDuplicatesResult>('/library/duplicates/merge', {
    method: 'POST', body: JSON.stringify(body),
  }),
  metadataOptions: () => request<MetadataOptions>('/library/metadata-options'),
  seriesGaps: () => request<SeriesGap[]>('/library/series'),
  searchSeries: (name: string, author: string) =>
    request<{ series: string; checked: number; grabbed: number; notFound: number; errors: string[] }>(
      '/library/series/search', { method: 'POST', body: JSON.stringify({ name, author }) }
    ),
  importSeries: (name: string, author: string) =>
    request<{ series: string; author: string; found: number; added: number; updated: number; ids: number[] }>(
      '/library/series/import', { method: 'POST', body: JSON.stringify({ name, author }) }
    ),
  matchCandidates: (id: number, q?: string) =>
    request<MatchCandidate[]>(`/books/${id}/matches${qs({ q }) }`),
  /** Calibre-style metadata lookup across the selected sources. Makes no changes. */
  searchBookMetadata: (id: number, params: {
    title?: string; author?: string; identifier?: string; isbn?: string;
    asin?: string; goodreads_id?: string; q?: string; sources?: string[];
  } = {}) =>
    request<MetadataSearchResponse>(`/books/${id}/metadata-search${qs({
      title: params.title,
      author: params.author,
      identifier: params.identifier,
      isbn: params.isbn,
      asin: params.asin,
      goodreads_id: params.goodreads_id,
      q: params.q,
      source: params.sources?.length ? params.sources.join(',') : undefined,
    })}`),
  matchBook: (id: number, foreignId: string) =>
    request<Book>(`/books/${id}/match`, { method: 'POST', body: JSON.stringify({ foreignId }) }),
  coverSearch: (id: number, params: { q?: string; title?: string; author?: string; isbn?: string } = {}) =>
    request<CoverSearchResult>(`/books/${id}/cover-search${qs({
      q: params.q, title: params.title, author: params.author, isbn: params.isbn,
    })}`),
  uploadCover: async (id: number, file: Blob) => {
    const res = await fetch(`${BASE}/books/${id}/cover`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Sign in to continue');
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
    return data as UploadCoverResult;
  },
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
    request<{ token: string; name: string; scope: string; label: string }>('/system/tokens', {
      method: 'POST', body: JSON.stringify({ name, scope }),
    }),
  updateToken: (id: number, scope: string) =>
    request<{ ok: boolean; id: number; scope: string }>(`/system/tokens/${id}`, {
      method: 'PUT', body: JSON.stringify({ scope }),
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
  updateUserRole: (id: number, role: 'admin' | 'user') =>
    request<UserAccount>(`/users/${id}`, { method: 'PUT', body: JSON.stringify({ role }) }),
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
  updateProfile: (id: number, body: { name?: string; formats?: string[]; cutoff?: string; upgradeAllowed?: boolean; isDefault?: boolean }) =>
    request<QualityProfile>(`/quality-profiles/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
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
  lookupManual: (guess: { title?: string; author?: string; isbn?: string }) =>
    request<{ matches: ManualMatch[]; error: string | null }>(
      `/manual-import/lookup${qs({ title: guess.title, author: guess.author, isbn: guess.isbn })}`
    ),
  applyManualImport: (path: string, target: ManualImportTarget, paths?: string[]) =>
    request<{ ok: boolean; bookId: number; path: string; format: string; files?: number; replaced: boolean }>('/manual-import', {
      method: 'POST', body: JSON.stringify({ path, paths, ...target }),
    }),
  bulkManualImport: (items: ({ path: string; paths?: string[] } & ManualImportTarget)[]) =>
    request<ManualBulkResult>('/manual-import/bulk', { method: 'POST', body: JSON.stringify({ items }) }),

  seriesRepair: () => request<SeriesRepairResult>('/library/series/repair', { method: 'POST' }),
  refreshAll: () => request<RefreshAllState>('/library/refresh-all', { method: 'POST' }),
  refreshAllState: () => request<RefreshAllState>('/library/refresh-all'),
  cancelRefreshAll: () => request<RefreshAllState>('/library/refresh-all/cancel', { method: 'POST' }),

  reviewQueue: () => request<ReviewListing>('/review-queue'),
  scanReviewQueue: () => request<{ found: number; added: number; removed: number; count: number }>(
    '/review-queue/scan', { method: 'POST' }
  ),
  dismissReview: (id: number) => request<{ ok: boolean }>(`/review-queue/${id}`, { method: 'DELETE' }),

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

  previewImportList: (csv: string) =>
    request<ImportListPreview>('/import-lists/preview', { method: 'POST', body: JSON.stringify({ csv }) }),
  applyImportList: (records: ImportListRecord[], monitor = true) =>
    request<ImportListResult>('/import-lists/apply', { method: 'POST', body: JSON.stringify({ records, monitor }) }),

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

export const yearOf = (date?: string | null) => (date ? date.slice(0, 4) : '');
