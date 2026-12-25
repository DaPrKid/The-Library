import { useEffect, useState } from 'react';
import { api, formatBytes, relativeTime } from '../lib/api';
import type { HistoryItem } from '../lib/api';
import { Empty, Loading, Progress, StatusBadge, toast, useApi } from '../components/ui';

export default function Activity() {
  const [tab, setTab] = useState<'queue' | 'history' | 'blocklist'>('queue');
  const [retrying, setRetrying] = useState(0);
  const [undoing, setUndoing] = useState(0);
  const queue = useApi(() => api.queue(), []);
  const history = useApi(() => api.history(), []);
  const blocked = useApi(() => api.blocklist(), []);

  // Poll while something is downloading.
  useEffect(() => {
    if (tab !== 'queue') return;
    const timer = setInterval(() => queue.reload(), 2500);
    return () => clearInterval(timer);
  }, [tab, queue.reload]);

  const remove = async (id: number, block = false) => {
    try {
      await api.removeQueue(id, block);
      toast(block ? 'Removed and blocked — it will not be grabbed again' : 'Removed from queue', 'success');
      queue.reload();
      blocked.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  /** Drop the failed release and search the book again right away. */
  const retry = async (id: number) => {
    setRetrying(id);
    try {
      const res = await api.retryQueue(id);
      const result = res.result;
      if (result?.grabbed) toast('Searched again — a new release was grabbed', 'success');
      else if (result?.reasons?.length) toast(`Searched again — ${result.reasons[0]}`, 'info');
      else toast('Searched again — no usable release yet', 'info');
      queue.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRetrying(0); }
  };

  const unblock = async (id: number) => {
    try {
      await api.unblock(id);
      toast('Release unblocked', 'success');
      blocked.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const undoHistory = async (item: HistoryItem) => {
    if (!item.book_id || !item.revision_id) return;
    if (!confirm(`Undo this metadata change for “${item.title}”?`)) return;
    setUndoing(item.id);
    try {
      await api.restoreRevision(item.book_id, item.revision_id);
      toast('Metadata restored', 'success');
      history.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setUndoing(0); }
  };

  const prune = async () => {
    try {
      const res = await api.prune();
      toast(`Cleared ${res.removed} finished item${res.removed === 1 ? '' : 's'}`, 'success');
      history.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const items = queue.data || [];

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Activity</h1>
          <p className="muted small">Downloads in flight and everything that happened in the library.</p>
        </div>
        <div className="page-actions">
          <button className="btn btn-ghost" onClick={prune}>Clear finished</button>
        </div>
      </header>

      <div className="tabs">
        <button className={tab === 'queue' ? 'tab active' : 'tab'} onClick={() => setTab('queue')}>
          Queue {items.length > 0 && <span className="tab-count">{items.length}</span>}
        </button>
        <button className={tab === 'history' ? 'tab active' : 'tab'} onClick={() => setTab('history')}>History</button>
        <button className={tab === 'blocklist' ? 'tab active' : 'tab'} onClick={() => setTab('blocklist')}>
          Blocklist {(blocked.data || []).length > 0 && <span className="tab-count">{(blocked.data || []).length}</span>}
        </button>
      </div>

      {tab === 'queue' && (
        <>
          {queue.loading && !queue.data && <Loading />}
          {!queue.loading && items.length === 0 && (
            <Empty title="Queue is empty" hint="Grab a release from a book’s search dialog and it will show up here." />
          )}
          <div className="queue-list">
            {items.map((item) => (
              <div key={item.id} className={`queue-item queue-${item.status}`}>
                <div className="queue-head">
                  <div className="queue-title">
                    <span className="link-strong">{item.book_title}</span>
                    <span className="muted small"> · {item.author_name}</span>
                    <div className="muted small queue-release" title={item.title}>{item.title}</div>
                  </div>
                  <div className="queue-side">
                    <StatusBadge status={item.status} />
                    {item.status === 'failed' && (
                      <button className="btn btn-xs" disabled={retrying === item.id}
                        title="Drop this release and search the book again"
                        onClick={() => retry(item.id)}>
                        {retrying === item.id ? 'Searching…' : 'Retry'}
                      </button>
                    )}
                    <button className="btn btn-xs btn-danger-ghost" title="Remove and never grab this release again"
                      onClick={() => remove(item.id, true)}>Block</button>
                    <button className="icon-btn" title="Remove from queue" onClick={() => remove(item.id)}>×</button>
                  </div>
                </div>
                <Progress value={item.status === 'failed' ? 100 : item.progress} />
                <div className="queue-foot muted small">
                  <span>{item.client_name || 'Unknown client'}{item.size ? ` · ${formatBytes(item.size)}` : ''}</span>
                  <span>{item.error ? <span className="text-danger">{item.error}</span> : `${Math.round(item.progress)}%`}</span>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      {tab === 'blocklist' && (
        <>
          {(blocked.data || []).length === 0 ? (
            <Empty title="Nothing is blocked" hint="Block a release from the queue and it will never be grabbed again." />
          ) : (
            <div className="history-list">
              {(blocked.data || []).map((item) => (
                <div key={item.id} className="history-row">
                  <span className="history-dot history-blocklisted" />
                  <div className="history-main">
                    <div>
                      <span className="link-strong">{item.book_title || item.title}</span>{' '}
                      <span className="muted small">{item.title}</span>
                    </div>
                    <div className="muted small">Blocked {relativeTime(item.created_at)} · {item.reason}</div>
                  </div>
                  <button className="btn btn-sm" onClick={() => unblock(item.id)}>Unblock</button>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {tab === 'history' && (
        <>
          {history.loading && !history.data && <Loading />}
          {!history.loading && (history.data || []).length === 0 && <Empty title="No history yet" hint="Grabs, imports and failures are recorded here." />}
          <div className="history-list">
            {(history.data || []).map((item) => (
              <div key={item.id} className="history-row">
                <span className={`history-dot history-${item.event_type}`} />
                <div className="history-main">
                  <div><span className="link-strong">{item.title || item.event_type}</span> <span className="muted small">{item.message}</span></div>
                </div>
                {(item.event_type === 'bookEdited' || item.event_type === 'metadataRestored')
                  && item.book_id && item.revision_id && (
                  <button className="btn btn-xs" type="button" disabled={undoing === item.id}
                    onClick={() => undoHistory(item)}>
                    {undoing === item.id ? 'Undoing…' : 'Undo'}
                  </button>
                )}
                <span className="muted small">{relativeTime(item.created_at)}</span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
