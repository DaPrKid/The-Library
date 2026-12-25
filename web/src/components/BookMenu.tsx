import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, bookFileUrl } from '../lib/api';
import type { Book, BookRevision } from '../lib/api';
import { toast } from './ui';
import { MetadataEditor } from './MetadataEditor';

type ConversionOption = { fileId: number; format: string; targets: string[] };

/**
 * The three-dot menu on a book. It offers the jobs that are about the book as a
 * whole: update its metadata, undo the last metadata edit, send or download the
 * file, or convert it to another format. The menu is drawn over the page so a
 * card or row in a scrolling panel never cuts it off.
 */
export function BookMenu({ book, onChanged }: { book: Book; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; right: number } | null>(null);
  const [options, setOptions] = useState<ConversionOption[] | null>(null);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [converting, setConverting] = useState('');
  const [opening, setOpening] = useState(false);
  const [revision, setRevision] = useState<BookRevision | null>(null);
  const [calibre, setCalibre] = useState<boolean | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [sending, setSending] = useState(false);
  const [editBook, setEditBook] = useState<Book | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const loadOptions = async () => {
    api.conversionTools().then((tools) => setCalibre(tools.calibre)).catch(() => {});
    if (!book.hasFile) { setOptions([]); return; }
    setLoadingOptions(true);
    try {
      setOptions(await api.convertTargets(book.id));
    } catch (err) {
      setOptions([]);
      toast((err as Error).message, 'error');
    } finally {
      setLoadingOptions(false);
    }
  };

  const loadRevision = async () => {
    try {
      const rows = await api.bookRevisions(book.id, 1);
      setRevision(rows[0] || null);
    } catch {
      setRevision(null);
    }
  };

  const toggle = () => {
    if (open) { setOpen(false); return; }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      const menuHeight = 340;
      const below = rect.bottom + 6;
      setPosition(below + menuHeight > window.innerHeight && rect.top > menuHeight
        ? { top: rect.top - menuHeight - 6, right: Math.max(8, window.innerWidth - rect.right) }
        : { top: below, right: Math.max(8, window.innerWidth - rect.right) });
    }
    setOpen(true);
    if (options === null && !loadingOptions) loadOptions();
    loadRevision();
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  // Keep the menu inside the screen once its real height is known.
  useLayoutEffect(() => {
    if (!open || !position || !menuRef.current || !buttonRef.current) return;
    const menu = menuRef.current.getBoundingClientRect();
    const button = buttonRef.current.getBoundingClientRect();
    if (menu.bottom > window.innerHeight - 8) {
      const top = Math.max(8, button.top - menu.height - 6);
      if (top !== position.top) setPosition({ ...position, top });
    }
  }, [open, position, options, revision]);

  const openEditor = async () => {
    setOpen(false);
    setOpening(true);
    try {
      setEditBook(await api.book(book.id));
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setOpening(false);
    }
  };

  const undoLastChange = async () => {
    if (!revision) return;
    if (!confirm(`Undo the last metadata change for “${book.title}”?`)) return;
    setUndoing(true);
    try {
      await api.restoreRevision(book.id, revision.id);
      toast('Metadata restored', 'success');
      setOpen(false);
      setRevision(null);
      onChanged();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setUndoing(false);
    }
  };

  const sendToKindle = async () => {
    setSending(true);
    try {
      const result = await api.sendToKindle(book.id);
      toast(`Sent ${result.file} to ${result.to}`, 'success');
      setOpen(false);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setSending(false);
    }
  };

  const convert = async (fileId: number, target: string) => {
    setConverting(`${fileId}-${target}`);
    try {
      const result = await api.convertBook(book.id, fileId, target);
      toast(`Converted to ${result.format.toUpperCase()} — ${result.name} added`, 'success');
      setOpen(false);
      setOptions(null);
      onChanged();
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setConverting('');
    }
  };

  const hasTargets = (options || []).some((option) => option.targets.length > 0);
  const primaryFormat = String(
    book.file?.format || book.files?.[0]?.format || book.file_format || ''
  ).toLowerCase();
  const canSendToKindle = book.hasFile && (primaryFormat === 'epub' || primaryFormat === 'pdf');

  return (
    <>
      <button ref={buttonRef} type="button" className="book-menu-btn" aria-label={`More actions for ${book.title}`}
        aria-haspopup="menu" aria-expanded={open} title="More actions"
        onClick={(event) => { event.stopPropagation(); toggle(); }}>
        <span aria-hidden="true">⋯</span>
      </button>

      {open && position && createPortal(
        <div ref={menuRef} className="book-menu" role="menu" style={{ top: position.top, right: position.right }}>
          <button type="button" className="book-menu-item" role="menuitem" disabled={opening}
            onClick={openEditor}>
            <span className="book-menu-mark" aria-hidden="true">✎</span>
            <span>{opening ? 'Opening…' : 'Update metadata'}</span>
          </button>
          {revision && (
            <button type="button" className="book-menu-item book-menu-item-undo" role="menuitem"
              disabled={undoing} onClick={undoLastChange}>
              <span className="book-menu-mark" aria-hidden="true">↺</span>
              <span className="book-menu-item-text">
                <span>{undoing ? 'Undoing…' : 'Undo last metadata change'}</span>
                {revision.summary && <span className="book-menu-item-note">{revision.summary}</span>}
              </span>
            </button>
          )}
          <div className="book-menu-sep" role="separator" />
          {book.hasFile && (
            <>
              {canSendToKindle && (
                <button type="button" className="book-menu-item" role="menuitem"
                  disabled={sending} onClick={sendToKindle}>
                  <span className="book-menu-mark" aria-hidden="true">✉</span>
                  <span>{sending ? 'Sending…' : 'Send to Kindle'}</span>
                </button>
              )}
              <a className="book-menu-item" role="menuitem" href={bookFileUrl(book.id)} download
                onClick={() => setOpen(false)}>
                <span className="book-menu-mark" aria-hidden="true">↓</span>
                <span>Download</span>
              </a>
              <div className="book-menu-sep" role="separator" />
            </>
          )}
          <div className="book-menu-label">Convert file</div>
          {calibre === false && (
            <div className="book-menu-note">
              Calibre is not installed, so PDF, MOBI and AZW3 output is off.
            </div>
          )}
          {loadingOptions && <div className="book-menu-note">Checking formats…</div>}
          {!loadingOptions && !book.hasFile && (
            <div className="book-menu-note">No file on the shelf yet.</div>
          )}
          {!loadingOptions && book.hasFile && !hasTargets && (
            <div className="book-menu-note">No other format is available.</div>
          )}
          {!loadingOptions && (options || []).map((option) => option.targets.map((target) => (
            <button key={`${option.fileId}-${target}`} type="button" className="book-menu-item" role="menuitem"
              disabled={!!converting} onClick={() => convert(option.fileId, target)}>
              <span className="book-menu-mark" aria-hidden="true">⇄</span>
              <span>{converting === `${option.fileId}-${target}`
                ? 'Converting…'
                : `Convert to ${target.toUpperCase()}`}</span>
              <span className="book-menu-from">{option.format.toUpperCase()}</span>
            </button>
          )))}
        </div>,
        document.body,
      )}

      {editBook && (
        <MetadataEditor key={editBook.id} book={editBook}
          onClose={() => setEditBook(null)}
          onSaved={() => { setEditBook(null); onChanged(); }}
          onChanged={onChanged}
          onNavigate={(next: Book) => setEditBook(next)} />
      )}
    </>
  );
}
