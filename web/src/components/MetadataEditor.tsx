import { useEffect, useMemo, useRef, useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { Book, MetadataCandidate, MetadataOptions, MetadataSearchResponse, MetadataSourceInfo } from '../lib/api';
import { Cover, Loading, Markdown, Modal, toast } from './ui';
import { CoverPicker } from './CoverPicker';

type FieldKey =
  | 'title' | 'sort_title' | 'author_name' | 'series' | 'series_index' | 'publisher'
  | 'release_date' | 'page_count' | 'language' | 'isbn' | 'tags' | 'overview' | 'cover_url'
  | 'read_status' | 'rating' | 'notes';

type FormState = Record<FieldKey, string>;

const DIFF_FIELDS: { key: FieldKey; label: string }[] = [
  { key: 'title', label: 'Title' },
  { key: 'sort_title', label: 'Title sort' },
  { key: 'author_name', label: 'Author' },
  { key: 'series', label: 'Series' },
  { key: 'series_index', label: 'Series index' },
  { key: 'publisher', label: 'Publisher' },
  { key: 'release_date', label: 'Published' },
  { key: 'page_count', label: 'Pages' },
  { key: 'language', label: 'Language' },
  { key: 'isbn', label: 'ISBN' },
  { key: 'tags', label: 'Tags' },
  { key: 'overview', label: 'Comments' },
  { key: 'cover_url', label: 'Cover' },
  { key: 'read_status', label: 'Reading status' },
  { key: 'rating', label: 'Rating' },
  { key: 'notes', label: 'Notes' },
];

// Search results carry no title-sort or reading values, so those are edited by hand.
const COMPARE_FIELDS = DIFF_FIELDS.filter((field) =>
  !['sort_title', 'read_status', 'rating', 'notes'].includes(field.key));

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const LANGUAGE_CODES = ['en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'no', 'da', 'pl', 'cs', 'ja', 'zh', 'ru'];

function formFromBook(book: Book): FormState {
  return {
    title: book.title || '',
    sort_title: book.sort_title || '',
    author_name: book.author_name || '',
    series: book.series || '',
    series_index: book.series_index || '',
    publisher: book.publisher || '',
    release_date: book.release_date ? String(book.release_date).slice(0, 10) : '',
    page_count: book.page_count ? String(book.page_count) : '',
    language: book.language || '',
    isbn: book.isbn || '',
    tags: (book.tags || []).join(', '),
    overview: book.overview || '',
    cover_url: book.cover_source_url || book.cover_url || '',
    read_status: book.read_status || 'unread',
    rating: book.rating ? String(book.rating) : '',
    notes: book.notes || '',
  };
}

/** Human value for one diff row. */
function displayValue(key: FieldKey, value: string): string {
  if (key === 'rating') return value ? `${value} / 5` : '';
  if (key === 'read_status') return value ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : '';
  return shortValue(value);
}

/** The same rule as the server: drop a leading article and lower-case it. */
function sortTitleOf(title: string): string {
  return String(title || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/\s+/g, ' ').trim();
}

function normValue(key: FieldKey, value: string): string {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (key === 'tags') {
    return text.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean).join(', ');
  }
  return text;
}

function shortValue(value: string, max = 150): string {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function candidateValue(candidate: MetadataCandidate, key: FieldKey): string {
  if (key === 'title') return candidate.title || '';
  if (key === 'author_name') return candidate.authorName || '';
  if (key === 'series') return candidate.series || '';
  if (key === 'series_index') return candidate.seriesIndex || '';
  if (key === 'publisher') return candidate.publisher || '';
  if (key === 'release_date') return candidate.releaseDate ? String(candidate.releaseDate).slice(0, 10) : '';
  if (key === 'page_count') return candidate.pageCount ? String(candidate.pageCount) : '';
  if (key === 'language') return candidate.language || '';
  if (key === 'isbn') return candidate.isbn || '';
  if (key === 'tags') return (candidate.tags || []).join(', ');
  if (key === 'overview') return candidate.overview || '';
  if (key === 'cover_url') return candidate.coverUrl || '';
  return '';
}

/**
 * Calibre-style metadata editor. The main view shows the cover and pending
 * changes on the left, metadata fields in the middle, and comments on the
 * right. Download metadata opens the source search and comparison workspace.
 */
export function MetadataEditor({ book, onClose, onSaved, onChanged, onNavigate }: {
  book: Book;
  onClose: () => void;
  onSaved: (book: Book) => void;
  /** Called after an immediate change such as a cover upload. */
  onChanged?: () => void;
  /** When given, the editor offers "Save and next" and passes the next full book. */
  onNavigate?: (book: Book) => void;
}) {
  // The shelf auto-refreshes; keep the values from the moment the dialog opened
  // as the baseline so the change list stays correct.
  const [initial, setInitial] = useState<FormState>(() => formFromBook(book));
  const [form, setForm] = useState<FormState>(initial);
  const [initialLock] = useState<boolean>(book.metadata_locked === undefined || book.metadata_locked === null
    ? true : Boolean(book.metadata_locked));
  const [lockEdits, setLockEdits] = useState(initialLock);
  const [saving, setSaving] = useState(false);
  const [commentTab, setCommentTab] = useState<'edit' | 'preview'>('edit');
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const [options, setOptions] = useState<MetadataOptions>({ authors: [], series: [], tags: [], publishers: [], languages: [] });
  const [nextBook, setNextBook] = useState<Book | null>(null);
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [coverOverride, setCoverOverride] = useState<string | null>(null);
  const [uploadingCover, setUploadingCover] = useState(false);
  const coverFileRef = useRef<HTMLInputElement>(null);
  const savedRef = useRef(false);
  const saveRef = useRef<(mode?: 'stay' | 'next') => Promise<void>>(async () => {});

  const [sources, setSources] = useState<MetadataSourceInfo[]>([]);
  const [checkedSources, setCheckedSources] = useState<Record<string, boolean>>({});
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const [searchTitle, setSearchTitle] = useState(book.title || '');
  const [searchAuthor, setSearchAuthor] = useState(book.author_name || '');
  const [searchIdentifier, setSearchIdentifier] = useState(book.isbn || '');
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState<MetadataSearchResponse | null>(null);
  const [searchError, setSearchError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [resultSource, setResultSource] = useState('all');
  const [selected, setSelected] = useState<MetadataCandidate | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let alive = true;
    api.searchBookMetadata(book.id)
      .then((result) => {
        if (!alive) return;
        setSources(result.sources || []);
        setCheckedSources(Object.fromEntries(
          (result.sources || []).filter((source) => source.enabled).map((source) => [source.id, true]),
        ));
      })
      .catch(() => { if (alive) setSources([]); })
      .finally(() => { if (alive) setSourcesLoading(false); });
    return () => { alive = false; };
  }, [book.id]);

  // Existing library values power autocomplete; a failed read still leaves free typing.
  useEffect(() => {
    let alive = true;
    api.metadataOptions()
      .then((result) => { if (alive) setOptions(result); })
      .catch(() => { /* suggestions are optional */ });
    return () => { alive = false; };
  }, []);

  // Next book in series order when the book belongs to a series, else title order
  // within the same author, for the "Save and next" workflow.
  useEffect(() => {
    let alive = true;
    api.books().then((list) => {
      if (!alive) return;
      const series = (book.series || '').trim();
      let ordered: Book[];
      if (series) {
        ordered = list.filter((item) => (item.series || '').trim().toLowerCase() === series.toLowerCase());
        ordered.sort((a, b) => {
          const aRaw = Number.parseFloat(a.series_index || '');
          const bRaw = Number.parseFloat(b.series_index || '');
          const aPos = Number.isFinite(aRaw) ? aRaw : Number.MAX_SAFE_INTEGER;
          const bPos = Number.isFinite(bRaw) ? bRaw : Number.MAX_SAFE_INTEGER;
          if (aPos !== bPos) return aPos - bPos;
          return byName.compare(a.title, b.title);
        });
      } else {
        ordered = list.filter((item) => item.author_id === book.author_id);
        ordered.sort((a, b) => byName.compare(a.title, b.title));
      }
      const index = ordered.findIndex((item) => item.id === book.id);
      setNextBook(index >= 0 && index < ordered.length - 1 ? ordered[index + 1] : null);
    }).catch(() => { if (alive) setNextBook(null); });
    return () => { alive = false; };
  }, [book.id, book.series, book.author_id]);

  const changed = useMemo(() => DIFF_FIELDS
    .filter((field) => normValue(field.key, form[field.key]) !== normValue(field.key, initial[field.key]))
    .map((field) => field.key), [form, initial]);
  const lockChanged = lockEdits !== initialLock;
  const dirty = changed.length > 0 || lockChanged;
  const isChanged = (key: FieldKey) => normValue(key, form[key]) !== normValue(key, initial[key]);
  const setField = (key: FieldKey, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const tagSuggestions = useMemo(() => {
    const current = new Set(form.tags.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean));
    return options.tags.filter((tag) => !current.has(tag.toLowerCase())).slice(0, 12);
  }, [form.tags, options.tags]);

  const languageOptions = useMemo(
    () => [...new Set([...options.languages, ...LANGUAGE_CODES])],
    [options.languages],
  );

  // Ctrl/Cmd+S saves. Escape is handled by Modal, which calls closeDialog below.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (dirty && !saving) void saveRef.current('stay');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [dirty, saving]);

  const results = search?.results || [];
  const shown = resultSource === 'all' ? results : results.filter((row) => row.source === resultSource);
  const sourceCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of search?.results || []) counts.set(row.source, (counts.get(row.source) || 0) + 1);
    return [...counts.entries()];
  }, [search]);
  const pickedCount = selected
    ? COMPARE_FIELDS.filter((field) => picked[field.key] && candidateValue(selected, field.key).trim()).length
    : 0;

  const resetForm = () => {
    setForm(initial);
    setLockEdits(initialLock);
    setCoverOverride(null);
    setSelected(null);
  };

  const resetSearchTerms = () => {
    setSearchTitle(book.title || '');
    setSearchAuthor(book.author_name || '');
    setSearchIdentifier(book.isbn || '');
  };

  const openSearch = () => {
    setSearchError('');
    setSearchOpen(true);
  };

  const runSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const chosen = sources.length
      ? sources.filter((source) => source.enabled && checkedSources[source.id]).map((source) => source.id)
      : undefined;
    if (sources.length && !chosen?.length) {
      setSearchError('Turn on at least one source to search.');
      return;
    }
    if (!searchTitle.trim() && !searchAuthor.trim() && !searchIdentifier.trim()) {
      setSearchError('Enter a title, an author or an identifier (ISBN, ASIN or Goodreads ID).');
      return;
    }
    setSearching(true);
    setSearchError('');
    setResultSource('all');
    setSelected(null);
    setPicked({});
    try {
      const result = await api.searchBookMetadata(book.id, {
        title: searchTitle.trim(),
        author: searchAuthor.trim(),
        identifier: searchIdentifier.trim(),
        sources: chosen,
      });
      setSearch(result);
      if (result.sources?.length) setSources(result.sources);
    } catch (err) {
      setSearch(null);
      setSearchError((err as Error).message);
    } finally {
      setSearching(false);
    }
  };

  const selectCandidate = (candidate: MetadataCandidate) => {
    setSelected(candidate);
    const next: Record<string, boolean> = {};
    for (const field of COMPARE_FIELDS) {
      const value = candidateValue(candidate, field.key).trim();
      next[field.key] = !!value && normValue(field.key, value) !== normValue(field.key, form[field.key]);
    }
    setPicked(next);
  };

  const applyCandidate = () => {
    if (!selected) return;
    const next = { ...form };
    let count = 0;
    for (const field of COMPARE_FIELDS) {
      if (!picked[field.key]) continue;
      const value = candidateValue(selected, field.key).trim();
      if (!value) continue;
      next[field.key] = value;
      count += 1;
    }
    if (!count) return;
    // A new title normally gets a fresh title sort unless it was set by hand.
    if (picked.title) {
      const newTitle = candidateValue(selected, 'title').trim();
      if (newTitle && (!form.sort_title.trim()
        || normValue('sort_title', form.sort_title) === normValue('sort_title', initial.sort_title))) {
        next.sort_title = sortTitleOf(newTitle);
      }
    }
    if (picked.cover_url) setCoverOverride(null);
    setForm(next);
    setSelected(null);
    setSearchOpen(false);
    toast(`Copied ${count} field${count === 1 ? '' : 's'} into the form — check the changes, then save`, 'success');
  };

  /** Wraps the selected comment text with Markdown, or inserts a placeholder. */
  const formatComment = (kind: 'bold' | 'italic' | 'quote' | 'link') => {
    const value = form.overview;
    const field = commentRef.current;
    const start = field?.selectionStart ?? value.length;
    const end = field?.selectionEnd ?? start;
    const selectedText = value.slice(start, end);
    let next = value;
    let nextStart = start;
    let nextEnd = end;
    if (kind === 'bold' || kind === 'italic') {
      const mark = kind === 'bold' ? '**' : '*';
      const text = selectedText || (kind === 'bold' ? 'bold text' : 'italic text');
      next = `${value.slice(0, start)}${mark}${text}${mark}${value.slice(end)}`;
      nextStart = start + mark.length;
      nextEnd = nextStart + text.length;
    } else if (kind === 'quote') {
      const quoted = (selectedText || 'Quote').split('\n').map((line) => `> ${line}`).join('\n');
      next = `${value.slice(0, start)}${quoted}${value.slice(end)}`;
      nextStart = start;
      nextEnd = start + quoted.length;
    } else {
      const text = selectedText || 'link text';
      const link = `[${text}](https://)`;
      next = `${value.slice(0, start)}${link}${value.slice(end)}`;
      nextStart = start + text.length + 3;
      nextEnd = nextStart + 8;
    }
    setField('overview', next);
    requestAnimationFrame(() => {
      const node = commentRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(nextStart, nextEnd);
    });
  };

  const save = async (mode: 'stay' | 'next' = 'stay') => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = { metadata_locked: lockEdits };
      for (const key of changed) {
        if (key === 'tags') {
          body.tags = form.tags.split(',').map((tag) => tag.trim()).filter(Boolean);
        } else if (key === 'page_count') {
          body.page_count = form.page_count.trim() ? Number(form.page_count) : null;
        } else if (key === 'release_date') {
          body.release_date = form.release_date || null;
        } else if (key === 'rating') {
          body.rating = form.rating.trim() ? Number(form.rating) : null;
        } else if (key === 'read_status') {
          body.read_status = form.read_status || 'unread';
        } else if (key === 'cover_url') {
          body.cover_url = form.cover_url.trim();
        } else if (key === 'sort_title') {
          body.sort_title = form.sort_title.trim() || sortTitleOf(form.title);
        } else {
          body[key] = form[key];
        }
      }
      const updated = await api.updateBook(book.id, body);
      savedRef.current = true;
      toast(changed.length
        ? `Saved ${changed.length} metadata change${changed.length === 1 ? '' : 's'}${lockChanged ? ' and the edit lock' : ''}`
        : 'Edit lock saved', 'success');
      if (mode === 'next' && onNavigate && nextBook) {
        try {
          const next = await api.book(nextBook.id);
          setSaving(false);
          onNavigate(next);
          return;
        } catch (err) {
          toast(`Saved, but could not open the next book: ${(err as Error).message}`, 'error');
        }
      }
      setSaving(false);
      onSaved(updated);
    } catch (err) {
      toast((err as Error).message, 'error');
      setSaving(false);
    }
  };
  saveRef.current = save;

  const addTag = (tag: string) => {
    const current = form.tags.split(',').map((part) => part.trim()).filter(Boolean);
    if (current.some((part) => part.toLowerCase() === tag.toLowerCase())) return;
    setField('tags', [...current, tag].join(', '));
  };

  const pickCover = (url: string) => {
    setCoverOverride(null);
    setField('cover_url', url);
    setCoverPickerOpen(false);
  };

  const handleCoverFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset first so picking the same file again still fires a change event.
    event.target.value = '';
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      toast('Choose a PNG, JPEG, WebP or GIF image', 'error');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      toast('The image is larger than 8 MB', 'error');
      return;
    }
    setUploadingCover(true);
    try {
      const result = await api.uploadCover(book.id, file);
      const url = result.book?.cover_url || result.coverUrl;
      // The cover route allows a long cache; a query makes the new jacket show now.
      setCoverOverride(`${url}${url.includes('?') ? '&' : '?'}v=${Date.now()}`);
      setForm((prev) => ({ ...prev, cover_url: url }));
      setInitial((prev) => ({ ...prev, cover_url: url }));
      savedRef.current = false;
      toast('Cover uploaded', 'success');
      onChanged?.();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setUploadingCover(false);
    }
  };

  const requestClose = () => {
    if (dirty && !savedRef.current && !confirm('Discard unsaved metadata changes?')) return;
    onClose();
  };

  // The parent Modal closes on Escape; while the cover picker is open, Escape
  // closes only the picker and never asks to discard the metadata form.
  const closeDialog = () => {
    if (coverPickerOpen) {
      setCoverPickerOpen(false);
      return;
    }
    requestClose();
  };

  const inputClass = (key: FieldKey) => `input${isChanged(key) ? ' meta-input-changed' : ''}`;
  const unsavedLabel = changed.length
    ? `${changed.length} unsaved change${changed.length === 1 ? '' : 's'}${lockChanged ? ' + lock' : ''}`
    : (lockChanged ? 'Unsaved edit lock change' : 'No unsaved changes');

  return (
    <>
    <Modal title={`Edit metadata — ${initial.title || book.title}`} onClose={closeDialog} wide tall
      footer={<>
        <span className="muted small meta-save-note">
          {unsavedLabel}
          {' · '}Saving backs up the old file, then rewrites it.
        </span>
        <button className="btn" type="button" onClick={resetForm} disabled={!dirty || saving}>
          Revert
        </button>
        <button className="btn" type="button" onClick={requestClose} disabled={saving}>Cancel</button>
        {onNavigate && nextBook && (
          <button className="btn" type="button" onClick={() => void save('next')}
            disabled={!dirty || saving} title={`Save and edit ${nextBook.title}`}>
            {saving ? 'Saving…' : 'Save and next'}
          </button>
        )}
        <button className="btn btn-primary" type="button" onClick={() => void save('stay')}
          disabled={!dirty || saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </>}>
      {searchOpen ? (
        <div className="meta-search-view">
          <div className="meta-search-head">
            <button className="btn btn-sm btn-ghost meta-back-btn" type="button" onClick={() => setSearchOpen(false)}>
              ← Back to metadata
            </button>
            <div className="meta-search-title">
              <h3>Download metadata</h3>
              <p className="muted small">
                Search by title, author, ISBN-10/13, ASIN or Goodreads ID across every source you turn on.
                Nothing changes until you copy fields into the form and save.
              </p>
            </div>
            {changed.length > 0 && (
              <span className="chip chip-accent">{changed.length} change{changed.length === 1 ? '' : 's'} ready</span>
            )}
          </div>

          <div className="meta-search-grid">
            <section className="meta-panel meta-search-panel">
              <div className="meta-panel-head">
                <h3>Search sources</h3>
              </div>

              {sourcesLoading ? (
                <Loading label="Reading metadata sources…" />
              ) : (
                <div className="meta-sources">
                  {sources.map((source) => (
                    <label key={source.id} className={`meta-source${source.enabled ? '' : ' is-disabled'}`}
                      title={source.enabled ? '' : source.hint}>
                      <input type="checkbox" checked={!!checkedSources[source.id]} disabled={!source.enabled}
                        onChange={(e) => setCheckedSources({ ...checkedSources, [source.id]: e.target.checked })} />
                      <span>{source.label}</span>
                      {!source.enabled && <span className="chip chip-muted">Needs key</span>}
                    </label>
                  ))}
                </div>
              )}
              {sources.some((source) => !source.enabled) && (
                <p className="muted small meta-source-hint">
                  {sources.filter((source) => !source.enabled)
                    .map((source) => `${source.label}: ${source.hint}`).join(' ')}
                </p>
              )}

              <form className="meta-search-form" onSubmit={runSearch}>
                <label className="field">
                  <span>Title</span>
                  <input className="input" value={searchTitle} onChange={(e) => setSearchTitle(e.target.value)}
                    placeholder="Book title" />
                </label>
                <label className="field">
                  <span>Author</span>
                  <input className="input" value={searchAuthor} onChange={(e) => setSearchAuthor(e.target.value)}
                    placeholder="Author name" />
                </label>
                <label className="field">
                  <span>ISBN / ASIN / Goodreads ID</span>
                  <input className="input" value={searchIdentifier} onChange={(e) => setSearchIdentifier(e.target.value)}
                    placeholder="978…, 0441…, B0… or 12345" />
                  <small className="muted">ISBN-10 or ISBN-13, ASIN, Goodreads ID or a link.</small>
                </label>
                <div className="meta-search-actions">
                  <button className="btn btn-primary" type="submit" disabled={searching || sourcesLoading}>
                    {searching ? 'Searching…' : 'Search sources'}
                  </button>
                  <button className="btn btn-ghost" type="button" onClick={resetSearchTerms} disabled={searching}>
                    Use current book
                  </button>
                </div>
              </form>

              {searchError && <div className="alert alert-error small">{searchError}</div>}
              {searching && <Loading label="Looking in the selected sources…" />}

              {search && !searching && (
                <>
                  {search.errors?.length > 0 && (
                    <div className="alert alert-warn small">
                      {search.errors.map((error) => `${error.label}: ${error.error}`).join(' · ')}
                    </div>
                  )}
                  {search.skipped && search.skipped.length > 0 && (
                    <p className="muted small meta-source-hint">
                      {search.skipped.map((entry) => `${entry.label} was not searched: ${entry.reason}`).join(' ')}
                    </p>
                  )}
                  {results.length === 0 ? (
                    <p className="muted small">
                      No results for “{search.query}”. Try fewer words, or check the ISBN, ASIN or Goodreads ID.
                    </p>
                  ) : (
                    <>
                      <div className="meta-source-tabs">
                        <button type="button" className={`meta-source-tab${resultSource === 'all' ? ' active' : ''}`}
                          onClick={() => setResultSource('all')}>
                          All <span>{results.length}</span>
                        </button>
                        {sourceCounts.map(([id, count]) => {
                          const label = search.sources?.find((source) => source.id === id)?.label
                            || results.find((row) => row.source === id)?.sourceLabel || id;
                          return (
                            <button key={id} type="button"
                              className={`meta-source-tab${resultSource === id ? ' active' : ''}`}
                              onClick={() => setResultSource(id)}>
                              {label} <span>{count}</span>
                            </button>
                          );
                        })}
                      </div>
                      <div className="meta-results">
                        {shown.map((candidate) => {
                          const active = selected?.source === candidate.source
                            && selected?.foreignId === candidate.foreignId;
                          return (
                            <button key={`${candidate.source}-${candidate.foreignId}`} type="button"
                              className={`meta-result${active ? ' is-active' : ''}`}
                              onClick={() => selectCandidate(candidate)}>
                              <Cover url={candidate.coverUrl} title={candidate.title} size="sm" />
                              <span className="meta-result-main">
                                <span className="meta-result-title">{candidate.title}</span>
                                <span className="muted small">
                                  {candidate.authorName || 'Unknown author'}
                                  {candidate.releaseDate ? ` · ${yearOf(candidate.releaseDate)}` : ''}
                                  {candidate.publisher ? ` · ${candidate.publisher}` : ''}
                                  {candidate.series
                                    ? ` · ${candidate.series}${candidate.seriesIndex ? ` #${candidate.seriesIndex}` : ''}`
                                    : ''}
                                </span>
                                <span className="meta-result-tags">
                                  <span className="chip">{candidate.sourceLabel}</span>
                                  {candidate.current && <span className="chip chip-accent">current record</span>}
                                  {candidate.tags?.length > 0 && (
                                    <span className="muted small">{candidate.tags.slice(0, 3).join(', ')}</span>
                                  )}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}
                </>
              )}
            </section>

            {selected ? (
              <section className="meta-panel meta-compare-panel">
                <div className="meta-panel-head meta-panel-head-row">
                  <div>
                    <h3>Review “{selected.title}”</h3>
                    <p className="muted small">
                      {selected.sourceLabel} · tick the fields to copy into the form, then press Update form.
                    </p>
                  </div>
                  <button className="icon-btn" type="button" onClick={() => setSelected(null)} aria-label="Close preview">
                    ×
                  </button>
                </div>
                <div className="meta-compare-wrap">
                  <table className="meta-compare">
                    <thead>
                      <tr><th>Use</th><th>Field</th><th>Current</th><th>New</th></tr>
                    </thead>
                    <tbody>
                      {COMPARE_FIELDS.map((field) => {
                        const next = candidateValue(selected, field.key);
                        const hasValue = !!next.trim();
                        const different = normValue(field.key, next) !== normValue(field.key, form[field.key]);
                        return (
                          <tr key={field.key}
                            className={`${picked[field.key] ? 'is-picked' : ''}${different ? ' is-diff' : ''}`}>
                            <td>
                              <input type="checkbox" checked={!!picked[field.key]} disabled={!hasValue}
                                onChange={(e) => setPicked({ ...picked, [field.key]: e.target.checked })}
                                aria-label={`Use ${field.label}`} />
                            </td>
                            <td className="meta-compare-label">{field.label}</td>
                            <td>
                              {field.key === 'cover_url' ? (
                                form.cover_url.trim()
                                  ? <Cover url={form.cover_url} title={form.title || book.title} size="sm" />
                                  : <span className="muted">—</span>
                              ) : form[field.key].trim() ? (
                                <span className="meta-cell-text">{form[field.key]}</span>
                              ) : <span className="muted">—</span>}
                            </td>
                            <td>
                              {field.key === 'cover_url' ? (
                                hasValue
                                  ? <Cover url={next} title={selected.title} size="sm" />
                                  : <span className="muted">—</span>
                              ) : hasValue ? (
                                <span className="meta-cell-text meta-new">{next}</span>
                              ) : <span className="muted">—</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="meta-compare-actions">
                  <span className="muted small">
                    {pickedCount ? `${pickedCount} field${pickedCount === 1 ? '' : 's'} selected` : 'Tick at least one field'}
                  </span>
                  <button className="btn btn-primary btn-sm" type="button" onClick={applyCandidate}
                    disabled={!pickedCount}>
                    {pickedCount ? `Update form (${pickedCount})` : 'Update form'}
                  </button>
                </div>
              </section>
            ) : (
              <section className="meta-panel meta-compare-empty">
                <div className="meta-compare-empty-mark">◫</div>
                <h3>Pick a result to compare</h3>
                <p className="muted small">
                  Choose a result on the left to see its fields beside your current metadata.
                  Tick what you want and press Update form.
                </p>
              </section>
            )}
          </div>
        </div>
      ) : (
        <div className="meta-editor">
          <aside className="meta-cover-col">
            <section className="meta-cover-card">
              <div className="meta-cover-frame">
                <Cover url={coverOverride || form.cover_url} title={form.title || book.title} size="lg" />
              </div>
              <div className="meta-cover-actions">
                <button className="btn btn-sm" type="button" onClick={openSearch}>
                  Find cover
                </button>
                <button className="btn btn-sm" type="button" onClick={() => setCoverPickerOpen(true)}>
                  Search covers
                </button>
                <button className="btn btn-sm" type="button" onClick={() => coverFileRef.current?.click()}
                  disabled={uploadingCover}>
                  {uploadingCover ? 'Uploading…' : 'Upload cover'}
                </button>
                <input ref={coverFileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif"
                  className="meta-cover-file" aria-label="Upload cover file"
                  style={{ display: 'none' }} onChange={handleCoverFile} />
                <button className="btn btn-sm btn-ghost" type="button"
                  onClick={() => { setCoverOverride(null); setField('cover_url', ''); }}
                  disabled={!form.cover_url && !coverOverride}>
                  Remove
                </button>
                {isChanged('cover_url') && (
                  <button className="btn btn-sm btn-ghost" type="button"
                    onClick={() => { setCoverOverride(null); setField('cover_url', initial.cover_url); }}>
                    Restore
                  </button>
                )}
              </div>
              <label className="field meta-cover-url">
                <span>Cover URL</span>
                <input className={inputClass('cover_url')} value={form.cover_url}
                  onChange={(e) => { setCoverOverride(null); setField('cover_url', e.target.value); }}
                  placeholder="https://… or upload a file" />
              </label>
            </section>

            <section className="meta-panel meta-changes">
              <div className="meta-panel-head meta-panel-head-row">
                <h3>Changes to save</h3>
                {changed.length > 0 && <span className="chip chip-accent">{changed.length}</span>}
              </div>
              {changed.length === 0 ? (
                <p className="muted small">
                  No changes yet. Edit a field, or use Download metadata to copy values from a source.
                </p>
              ) : (
                <div className="meta-diff-list">
                  {DIFF_FIELDS.filter((field) => changed.includes(field.key)).map((field) => (
                    <div key={field.key} className="meta-diff-row">
                      <span className="meta-diff-label">{field.label}</span>
                      <div className="meta-diff-values">
                        <span className="meta-diff-pair">
                          <span className="meta-diff-tag">Current</span>
                          <span className="meta-old" title={initial[field.key]}>
                            {displayValue(field.key, initial[field.key]) || '—'}
                          </span>
                        </span>
                        <span className="meta-diff-pair">
                          <span className="meta-diff-tag">New</span>
                          <span className="meta-new" title={form[field.key]}>
                            {displayValue(field.key, form[field.key]) || '—'}
                          </span>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </aside>

          <div className="meta-main-col">
            <section className="meta-panel meta-fields-panel">
              <div className="meta-panel-head">
                <h3>Book metadata</h3>
                <p className="muted small">
                  Current values for this book. Changed fields are highlighted in amber.
                </p>
              </div>

              <div className="meta-field-grid">
                <label className="field field-full">
                  <span>Title</span>
                  <input className={inputClass('title')} value={form.title}
                    onChange={(e) => setField('title', e.target.value)} />
                </label>
                <label className="field">
                  <span>Author</span>
                  <input className={inputClass('author_name')} value={form.author_name}
                    list="meta-author-options" placeholder="Pick an author or type a new one"
                    onChange={(e) => setField('author_name', e.target.value)} />
                  <datalist id="meta-author-options">
                    {options.authors.slice(0, 300).map((name) => <option key={name} value={name} />)}
                  </datalist>
                </label>
                <label className="field">
                  <span>Title sort</span>
                  <input className={inputClass('sort_title')} value={form.sort_title}
                    onChange={(e) => setField('sort_title', e.target.value)} placeholder="Title without a leading article" />
                </label>
                <label className="field">
                  <span>Series</span>
                  <input className={inputClass('series')} value={form.series} list="meta-series-options"
                    onChange={(e) => setField('series', e.target.value)} placeholder="No series" />
                  <datalist id="meta-series-options">
                    {options.series.slice(0, 300).map((name) => <option key={name} value={name} />)}
                  </datalist>
                </label>
                <label className="field">
                  <span>Series index</span>
                  <input className={inputClass('series_index')} value={form.series_index}
                    onChange={(e) => setField('series_index', e.target.value)} placeholder="1" />
                </label>
                <label className="field">
                  <span>Publisher</span>
                  <input className={inputClass('publisher')} value={form.publisher} list="meta-publisher-options"
                    onChange={(e) => setField('publisher', e.target.value)} />
                  <datalist id="meta-publisher-options">
                    {options.publishers.slice(0, 200).map((name) => <option key={name} value={name} />)}
                  </datalist>
                </label>
                <label className="field">
                  <span>Published</span>
                  <input className={inputClass('release_date')} type="date" value={form.release_date}
                    onChange={(e) => setField('release_date', e.target.value)} />
                </label>
                <label className="field">
                  <span>Pages</span>
                  <input className={inputClass('page_count')} type="number" min={1} value={form.page_count}
                    onChange={(e) => setField('page_count', e.target.value)} placeholder="0" />
                </label>
                <label className="field">
                  <span>Language</span>
                  <input className={inputClass('language')} value={form.language}
                    onChange={(e) => setField('language', e.target.value)} placeholder="en" list="meta-language-options" />
                  <datalist id="meta-language-options">
                    {languageOptions.map((code) => (
                      <option key={code} value={code} />
                    ))}
                  </datalist>
                </label>
                <label className="field field-full">
                  <span>Tags</span>
                  <input className={inputClass('tags')} value={form.tags}
                    onChange={(e) => setField('tags', e.target.value)} placeholder="fantasy, magic, adventure" />
                  {tagSuggestions.length > 0 && (
                    <span className="meta-tags-suggest" aria-label="Tag suggestions">
                      {tagSuggestions.map((tag) => (
                        <button key={tag} type="button" className="chip meta-tag-suggest"
                          onClick={() => addTag(tag)}>
                          {tag}
                        </button>
                      ))}
                    </span>
                  )}
                  <small className="muted">Separate tags with commas. Pick a suggestion or type a new tag.</small>
                </label>
                <label className="field field-full">
                  <span>ISBN</span>
                  <input className={inputClass('isbn')} value={form.isbn}
                    onChange={(e) => setField('isbn', e.target.value)} placeholder="ISBN-10 or ISBN-13" />
                </label>
              </div>

              <div className="meta-reading">
                <div className="meta-panel-head meta-reading-head">
                  <h3>Reading</h3>
                  <p className="muted small">Private to your library. Not written into the book file.</p>
                </div>
                <div className="meta-reading-grid">
                  <label className="field">
                    <span>Reading status</span>
                    <select className={inputClass('read_status')} value={form.read_status}
                      onChange={(e) => setField('read_status', e.target.value)}>
                      <option value="unread">Unread</option>
                      <option value="reading">Reading</option>
                      <option value="read">Read</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>Rating</span>
                    <select className={inputClass('rating')} value={form.rating}
                      onChange={(e) => setField('rating', e.target.value)}>
                      <option value="">No rating</option>
                      {[1, 2, 3, 4, 5].map((value) => (
                        <option key={value} value={String(value)}>{'★'.repeat(value)} ({value})</option>
                      ))}
                    </select>
                  </label>
                  <label className="field field-full">
                    <span>Notes</span>
                    <textarea className={`${inputClass('notes')} meta-textarea meta-notes`} rows={2}
                      value={form.notes} onChange={(e) => setField('notes', e.target.value)}
                      placeholder="Private notes about this book…" />
                  </label>
                </div>
              </div>

              <label className="field checkline meta-lock">
                <input type="checkbox" checked={lockEdits} onChange={(e) => setLockEdits(e.target.checked)} />
                <span>Protect my edits — refreshes will not overwrite them</span>
              </label>

              <button className="btn meta-download-btn" type="button" onClick={openSearch}>
                Download metadata
              </button>
            </section>
          </div>

          <div className="meta-comments-col">
            <section className="meta-panel meta-comments-panel">
              <div className="meta-comments-head">
                <div>
                  <h3>Comments</h3>
                  <p className="muted small">Shown on the book page. Markdown is supported.</p>
                </div>
                <div className="meta-comment-tabs" role="tablist" aria-label="Comments view">
                  <button type="button" role="tab" aria-selected={commentTab === 'edit'}
                    className={`meta-comment-tab${commentTab === 'edit' ? ' active' : ''}`}
                    onClick={() => setCommentTab('edit')}>
                    Markdown
                  </button>
                  <button type="button" role="tab" aria-selected={commentTab === 'preview'}
                    className={`meta-comment-tab${commentTab === 'preview' ? ' active' : ''}`}
                    onClick={() => setCommentTab('preview')}>
                    Preview
                  </button>
                </div>
              </div>

              {commentTab === 'edit' ? (
                <>
                  <div className="meta-comment-toolbar" role="toolbar" aria-label="Comment formatting">
                    <button className="meta-format-btn" type="button" title="Bold" aria-label="Bold"
                      onClick={() => formatComment('bold')}>
                      <strong>B</strong>
                    </button>
                    <button className="meta-format-btn" type="button" title="Italic" aria-label="Italic"
                      onClick={() => formatComment('italic')}>
                      <em>I</em>
                    </button>
                    <button className="meta-format-btn" type="button" title="Quote" aria-label="Quote"
                      onClick={() => formatComment('quote')}>
                      ❝
                    </button>
                    <button className="meta-format-btn" type="button" title="Link" aria-label="Insert link"
                      onClick={() => formatComment('link')}>
                      Link
                    </button>
                  </div>
                  <textarea ref={commentRef} className={`${inputClass('overview')} meta-textarea meta-comment-box`}
                    value={form.overview} onChange={(e) => setField('overview', e.target.value)}
                    placeholder="Book description…" />
                </>
              ) : (
                <div className="meta-comment-preview">
                  <Markdown text={form.overview} />
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </Modal>
    {coverPickerOpen && (
      <CoverPicker book={book} currentUrl={form.cover_url} onPick={pickCover}
        onClose={() => setCoverPickerOpen(false)} />
    )}
    </>
  );
}
