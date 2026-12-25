import { useState } from 'react';
import { api } from '../lib/api';
import { Modal, toast, useApi } from './ui';

const EMPTY_FORM = {
  author_name: '', series: '', series_index: '', publisher: '', language: '', tags: '',
  read_status: '', rating: '', release_date: '', page_count: '', overview: '', notes: '',
};

const FORM_KEYS = Object.keys(EMPTY_FORM) as (keyof typeof EMPTY_FORM)[];

/**
 * Applies one set of metadata values to several picked books at once. Blank
 * fields are left alone, so only the values the user fills in are sent.
 */
export function BatchEditModal({ ids, onClose, onDone }: {
  ids: number[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [tagsMode, setTagsMode] = useState<'replace' | 'add'>('add');
  const [rewrite, setRewrite] = useState(false);
  const [refresh, setRefresh] = useState(false);
  const [convert, setConvert] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tools = useApi(() => api.conversionTools(), []);

  const setField = (key: keyof typeof EMPTY_FORM, value: string) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const hasField = FORM_KEYS.some((key) => form[key].trim() !== '');
  const hasWork = ids.length > 0 && (hasField || rewrite || refresh || !!convert);

  const apply = async () => {
    if (!hasWork || busy) return;
    setBusy(true);
    setError('');
    try {
      const fields: Record<string, unknown> = {};
      for (const key of FORM_KEYS) {
        const raw = form[key].trim();
        if (!raw) continue;
        if (key === 'page_count') {
          const pages = Number(raw);
          if (!Number.isFinite(pages) || pages <= 0) {
            throw new Error('Pages must be a positive number');
          }
          fields.page_count = pages;
        } else if (key === 'rating') {
          fields.rating = Number(raw);
        } else {
          fields[key] = raw;
        }
      }
      const res = await api.batchEditBooks({
        ids,
        fields,
        tagsMode,
        rewrite,
        refresh,
        convert: convert || undefined,
      });
      const parts = [`Updated ${res.updated}`];
      if (res.refreshed) parts.push(`refreshed ${res.refreshed}`);
      if (res.rewritten) parts.push(`rewrote ${res.rewritten} file${res.rewritten === 1 ? '' : 's'}`);
      if (res.converted) parts.push(`converted ${res.converted}`);
      if (res.skipped) parts.push(`skipped ${res.skipped}`);
      if (res.failed) parts.push(`failed ${res.failed}`);
      toast(parts.join(' · '), res.failed ? 'error' : 'success');
      onDone();
      onClose();
    } catch (err) {
      const message = (err as Error).message;
      setError(message);
      toast(message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Edit metadata for ${ids.length} book${ids.length === 1 ? '' : 's'}`} onClose={onClose} wide
      footer={<>
        <span className="muted small">Blank fields stay as they are. Titles are not changed in bulk.</span>
        <button className="btn" type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={apply} disabled={!hasWork || busy}>
          {busy ? 'Working…' : `Apply to ${ids.length} book${ids.length === 1 ? '' : 's'}`}
        </button>
      </>}>
      <p className="muted small">
        The values you fill in are written to all {ids.length} picked book{ids.length === 1 ? '' : 's'}.
        Leave a field blank to keep each book's own value.
      </p>
      {error && <div className="alert alert-error">{error}</div>}

      <div className="form-grid batch-edit-grid">
        <label className="field">
          <span>Author</span>
          <input className="input" value={form.author_name} placeholder="Leave blank to keep"
            onChange={(e) => setField('author_name', e.target.value)} />
        </label>
        <label className="field">
          <span>Series</span>
          <input className="input" value={form.series} placeholder="Leave blank to keep"
            onChange={(e) => setField('series', e.target.value)} />
        </label>
        <label className="field">
          <span>Series index</span>
          <input className="input" value={form.series_index} placeholder="Leave blank to keep"
            onChange={(e) => setField('series_index', e.target.value)} />
        </label>
        <label className="field">
          <span>Publisher</span>
          <input className="input" value={form.publisher} placeholder="Leave blank to keep"
            onChange={(e) => setField('publisher', e.target.value)} />
        </label>
        <label className="field">
          <span>Language</span>
          <input className="input" value={form.language} placeholder="Leave blank to keep"
            onChange={(e) => setField('language', e.target.value)} />
        </label>
        <label className="field">
          <span>Published</span>
          <input className="input" type="date" value={form.release_date}
            onChange={(e) => setField('release_date', e.target.value)} />
        </label>
        <label className="field">
          <span>Pages</span>
          <input className="input" type="number" min={1} value={form.page_count}
            placeholder="Leave blank to keep"
            onChange={(e) => setField('page_count', e.target.value)} />
        </label>
        <label className="field">
          <span>Reading status</span>
          <select className="input" value={form.read_status}
            onChange={(e) => setField('read_status', e.target.value)}>
            <option value="">Keep current status</option>
            <option value="unread">Unread</option>
            <option value="reading">Reading</option>
            <option value="read">Read</option>
          </select>
        </label>
        <label className="field">
          <span>Rating</span>
          <select className="input" value={form.rating}
            onChange={(e) => setField('rating', e.target.value)}>
            <option value="">Keep current rating</option>
            <option value="1">1 star</option>
            <option value="2">2 stars</option>
            <option value="3">3 stars</option>
            <option value="4">4 stars</option>
            <option value="5">5 stars</option>
          </select>
        </label>
        <label className="field field-full">
          <span>Tags</span>
          <input className="input" value={form.tags} placeholder="Leave blank to keep — fantasy, magic"
            onChange={(e) => setField('tags', e.target.value)} />
          <small className="muted">Separate tags with commas.</small>
        </label>
      </div>

      <div className="batch-tags-mode" role="radiogroup" aria-label="How to apply tags">
        <label className="checkline">
          <input type="radio" name="batch-tags-mode" checked={tagsMode === 'add'}
            onChange={() => setTagsMode('add')} />
          <span>Add to existing tags</span>
        </label>
        <label className="checkline">
          <input type="radio" name="batch-tags-mode" checked={tagsMode === 'replace'}
            onChange={() => setTagsMode('replace')} />
          <span>Replace tags</span>
        </label>
      </div>

      <div className="form-grid batch-edit-grid">
        <label className="field field-full">
          <span>Comments</span>
          <textarea className="input batch-edit-textarea" rows={3} value={form.overview}
            placeholder="Leave blank to keep"
            onChange={(e) => setField('overview', e.target.value)} />
        </label>
        <label className="field field-full">
          <span>Notes</span>
          <textarea className="input batch-edit-textarea" rows={2} value={form.notes}
            placeholder="Leave blank to keep"
            onChange={(e) => setField('notes', e.target.value)} />
        </label>
      </div>

      <div className="batch-edit-checks">
        <label className="checkline">
          <input type="checkbox" checked={refresh} onChange={(e) => setRefresh(e.target.checked)} />
          <span>Refresh details from metadata sources first (slower)</span>
        </label>
        <label className="checkline">
          <input type="checkbox" checked={rewrite} onChange={(e) => setRewrite(e.target.checked)} />
          <span>Rewrite metadata in the book files</span>
        </label>
        <label className="field batch-convert-field">
          <span>Convert files to</span>
          <select className="input" value={convert} onChange={(e) => setConvert(e.target.value)}>
            <option value="">Do not convert</option>
            <option value="epub">EPUB</option>
            {tools.data?.calibre && <option value="mobi">MOBI</option>}
            {tools.data?.calibre && <option value="azw3">AZW3</option>}
            {tools.data?.calibre && <option value="pdf">PDF</option>}
            <option value="txt">TXT</option>
            <option value="html">HTML</option>
            <option value="fb2">FB2</option>
          </select>
          <small className="muted">Books that already have this format are skipped.</small>
          {tools.data && !tools.data.calibre && (
            <small className="muted">
              Calibre is not installed. Install Calibre (ebook-convert) to add PDF, MOBI and AZW3 output.
            </small>
          )}
        </label>
      </div>
    </Modal>
  );
}
