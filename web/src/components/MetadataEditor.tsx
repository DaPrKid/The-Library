import { useEffect, useMemo, useState } from 'react';
import { api, yearOf } from '../lib/api';
import type { Book, MetadataCandidate, MetadataSearchResponse, MetadataSourceInfo } from '../lib/api';
import { Cover, Loading, Modal, toast } from './ui';

type FieldKey =
  | 'title' | 'sort_title' | 'author_name' | 'series' | 'series_index' | 'publisher'
  | 'release_date' | 'page_count' | 'language' | 'isbn' | 'tags' | 'overview' | 'cover_url';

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
];

// Search results carry no title-sort value, so that field is edited by hand.
const COMPARE_FIELDS = DIFF_FIELDS.filter((field) => field.key !== 'sort_title');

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
  };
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

function shortValue(value: string, max = 190): string {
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
 * Calibre-style metadata editor. The left side holds every current field and
 * the list of unsaved changes; the right side searches metadata sources and
 * compares a chosen result field by field before anything is copied or saved.
 */
export function MetadataEditor({ book, onClose, onSaved }: {
  book: Book;
  onClose: () => void;
  onSaved: (book: Book) => void;
}) {
  // The shelf auto-refreshes; keep the values from the moment the dialog opened
  // as the baseline so the change list stays correct.
  const [initial] = useState<FormState>(() => formFromBook(book));
  const [form, setForm] = useState<FormState>(initial);
  const [lockEdits, setLockEdits] = useState(true);
  const [saving, setSaving] = useState(false);

  const [sources, setSources] = useState<MetadataSourceInfo[]>([]);
  const [checkedSources, setCheckedSources] = useState<Record<string, boolean>>({});
  const [sourcesLoading, setSourcesLoading] = useState(true);
  const [searchTitle, setSearchTitle] = useState(book.title || '');
  const [searchAuthor, setSearchAuthor] = useState(book.author_name || '');
  const [searchIdentifier, setSearchIdentifier] = useState(book.isbn || '');
  const [searching, setSearching] = useState(false);
  const [search, setSearch] = useState<MetadataSearchResponse | null>(null);
  const [searchError, setSearchError] = useState('');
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

  const changed = useMemo(() => DIFF_FIELDS
    .filter((field) => normValue(field.key, form[field.key]) !== normValue(field.key, initial[field.key]))
    .map((field) => field.key), [form, initial]);
  const isChanged = (key: FieldKey) => normValue(key, form[key]) !== normValue(key, initial[key]);
  const setField = (key: FieldKey, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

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
    setSelected(null);
  };

  const resetSearchTerms = () => {
    setSearchTitle(book.title || '');
    setSearchAuthor(book.author_name || '');
    setSearchIdentifier(book.isbn || '');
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
    setForm(next);
    setSelected(null);
    toast(`Copied ${count} field${count === 1 ? '' : 's'} into the form — check the changes, then save`, 'success');
  };

  const save = async () => {
    if (!changed.length) return;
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
        } else if (key === 'cover_url') {
          body.cover_url = form.cover_url.trim();
        } else if (key === 'sort_title') {
          body.sort_title = form.sort_title.trim() || sortTitleOf(form.title);
        } else {
          body[key] = form[key];
        }
      }
      const updated = await api.updateBook(book.id, body);
      toast(`Saved ${changed.length} metadata change${changed.length === 1 ? '' : 's'}`, 'success');
      onSaved(updated);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const inputClass = (key: FieldKey) => `input${isChanged(key) ? ' meta-input-changed' : ''}`;

  return (
    <Modal title={`Edit metadata — ${initial.title || book.title}`} onClose={onClose} wide tall
      footer={<>
        <span className="muted small meta-save-note">
          {changed.length
            ? `${changed.length} unsaved change${changed.length === 1 ? '' : 's'}`
            : 'No unsaved changes'}
          {' · '}Saving also rewrites the book file.
        </span>
        <button className="btn" type="button" onClick={resetForm} disabled={!changed.length || saving}>
          Revert
        </button>
        <button className="btn" type="button" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={save} disabled={!changed.length || saving}>
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </>}>
      <div className="meta-editor">
        <div className="meta-col">
          <section className="meta-panel">
            <div className="meta-panel-head">
              <h3>Book metadata</h3>
              <p className="muted small">
                Every field Calibre keeps, in one place. Edit by hand here, or copy values from a source on the right.
              </p>
            </div>

            <div className="meta-cover-row">
              <Cover url={form.cover_url} title={form.title || book.title} size="lg" />
              <div className="meta-cover-fields">
                <label className="field">
                  <span>Cover URL</span>
                  <input className={inputClass('cover_url')} value={form.cover_url}
                    onChange={(e) => setField('cover_url', e.target.value)}
                    placeholder="https://…" />
                  <small className="muted">Paste a cover link, or pick one from a search result.</small>
                </label>
                {isChanged('cover_url') && (
                  <button className="btn btn-xs btn-ghost" type="button"
                    onClick={() => setField('cover_url', initial.cover_url)}>
                    Restore current cover
                  </button>
                )}
              </div>
            </div>

            <div className="form-grid meta-form-grid">
              <label className="field field-full">
                <span>Title</span>
                <input className={inputClass('title')} value={form.title}
                  onChange={(e) => setField('title', e.target.value)} />
              </label>
              <label className="field">
                <span>Title sort</span>
                <input className={inputClass('sort_title')} value={form.sort_title}
                  onChange={(e) => setField('sort_title', e.target.value)} placeholder="Title without a leading article" />
              </label>
              <label className="field">
                <span>Author</span>
                <input className={inputClass('author_name')} value={form.author_name}
                  onChange={(e) => setField('author_name', e.target.value)} />
              </label>
              <label className="field">
                <span>Series</span>
                <input className={inputClass('series')} value={form.series}
                  onChange={(e) => setField('series', e.target.value)} placeholder="No series" />
              </label>
              <label className="field">
                <span>Series index</span>
                <input className={inputClass('series_index')} value={form.series_index}
                  onChange={(e) => setField('series_index', e.target.value)} placeholder="1" />
              </label>
              <label className="field">
                <span>Publisher</span>
                <input className={inputClass('publisher')} value={form.publisher}
                  onChange={(e) => setField('publisher', e.target.value)} />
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
                  {['en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'sv', 'no', 'da', 'pl', 'cs', 'ja', 'zh', 'ru'].map((code) => (
                    <option key={code} value={code} />
                  ))}
                </datalist>
              </label>
              <label className="field field-full">
                <span>ISBN</span>
                <input className={inputClass('isbn')} value={form.isbn}
                  onChange={(e) => setField('isbn', e.target.value)} placeholder="ISBN-10 or ISBN-13" />
              </label>
              <label className="field field-full">
                <span>Tags</span>
                <input className={inputClass('tags')} value={form.tags}
                  onChange={(e) => setField('tags', e.target.value)} placeholder="fantasy, magic, adventure" />
                <small className="muted">Separate tags with commas.</small>
              </label>
              <label className="field field-full">
                <span>Comments</span>
                <textarea className={`${inputClass('overview')} meta-textarea`} rows={6} value={form.overview}
                  onChange={(e) => setField('overview', e.target.value)} placeholder="Book description…" />
              </label>
            </div>

            <label className="field checkline meta-lock">
              <input type="checkbox" checked={lockEdits} onChange={(e) => setLockEdits(e.target.checked)} />
              <span>Protect my edits — refreshes will not overwrite them</span>
            </label>
          </section>

          <section className="meta-panel">
            <div className="meta-panel-head meta-panel-head-row">
              <h3>Changes to save</h3>
              {changed.length > 0 && <span className="chip chip-accent">{changed.length}</span>}
            </div>
            {changed.length === 0 ? (
              <p className="muted small">
                Nothing changed yet. Edit a field on the left, or pick a search result and copy its fields.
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
                          {shortValue(initial[field.key]) || '—'}
                        </span>
                      </span>
                      <span className="meta-diff-pair">
                        <span className="meta-diff-tag">New</span>
                        <span className="meta-new" title={form[field.key]}>
                          {shortValue(form[field.key]) || '—'}
                        </span>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="meta-col">
          <section className="meta-panel">
            <div className="meta-panel-head">
              <h3>Search metadata</h3>
              <p className="muted small">
                Search like Calibre: by title, author, ISBN-10/13, ASIN or Goodreads ID, across every source you turn
                on. Nothing changes until you copy fields into the form and save.
              </p>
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

          {selected && (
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
          )}
        </div>
      </div>
    </Modal>
  );
}
