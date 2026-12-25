import { useEffect, useState } from 'react';
import { api, formatBytes, relativeTime, systemBackupUrl } from '../lib/api';
import type {
  ApiToken, BackfillState, BackupCheck, ConversionFile, DuplicateGroup, RefreshAllState, ScanResult, SeriesGap,
  SeriesRepairResult, Settings, SystemStatus, UserAccount,
} from '../lib/api';
import { Loading, toast, useApi } from '../components/ui';

/** The scopes a token may hold, in the order the picker offers them. */
const TOKEN_SCOPE_OPTIONS = [
  { value: 'read', label: 'Read only' },
  { value: 'search:read,requests:write', label: 'Search and request' },
  { value: 'search:read', label: 'Search only' },
  { value: 'requests:write', label: 'Request only' },
  { value: 'full', label: 'Read and write (admin)' },
];

const tokenScopeLabel = (scope: string) =>
  TOKEN_SCOPE_OPTIONS.find((option) => option.value === scope)?.label || scope;

/** Copies text, with a fallback for plain-HTTP LAN installs where the clipboard API is missing. */
async function copyText(text: string, label: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const field = document.createElement('textarea');
      field.value = text;
      document.body.appendChild(field);
      field.select();
      document.execCommand('copy');
      field.remove();
    }
    toast(`${label} copied`, 'success');
  } catch {
    toast('Could not copy — select the key and copy it by hand', 'error');
  }
}

/**
 * One place for every API key: the main read/write key and the named keys with
 * narrower scopes. Each key is saved so it can be shown again at any time.
 */
export function ApiKeysSettings() {
  const apiKey = useApi(() => api.apiKey(), []);
  const tokens = useApi(() => api.tokens(), []);
  const [tokenForm, setTokenForm] = useState({ name: '', scope: 'read' });
  const [shown, setShown] = useState<Record<number, boolean>>({});
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);

  const addToken = async () => {
    if (tokenForm.name.trim().length < 2) return;
    setBusy(true);
    try {
      await api.createToken(tokenForm.name.trim(), tokenForm.scope);
      setTokenForm({ ...tokenForm, name: '' });
      tokens.reload();
      toast('Key created — press Show to read it', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const changeTokenScope = async (token: ApiToken, scope: string) => {
    try {
      await api.updateToken(token.id, scope);
      toast('Key scope updated', 'success');
      tokens.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const revokeToken = async (token: ApiToken) => {
    if (!confirm(`Revoke “${token.name}”? Scripts using it stop working immediately.`)) return;
    try { await api.deleteToken(token.id); toast('Key revoked', 'success'); tokens.reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  const requestNewApiKey = async () => {
    if (!confirm('Make a new main key? The current main key stops working immediately, so every app using it must be updated. Named keys keep working.')) return;
    setRotating(true);
    try {
      await api.rotateApiKey();
      apiKey.reload();
      toast('New main key made', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRotating(false); }
  };

  return (
    <section className="panel">
      <div className="panel-title">
        <h2>API keys</h2>
        <p className="muted small">
          Other apps — Prowlarr, dashboards, scripts — can use a key instead of a login. Send it as
          {' '}<code>X-Api-Key: …</code> or <code>Authorization: Bearer …</code>, to <code>/api</code>
          {' '}or the Readarr-compatible <code>/api/v1</code>. Treat every key like a password.
        </p>
      </div>

      <h3 className="small">Main key</h3>
      <p className="muted small">
        Can read and write everything, as an administrator. Use it for Prowlarr and the
        Readarr-compatible API.
      </p>
      {apiKey.loading && !apiKey.data && <Loading label="Reading API key…" />}
      {apiKey.error && <div className="alert alert-error">{apiKey.error}</div>}
      {apiKey.data && (
        <>
          <label className="field">
            <span>Key</span>
            <input className="input" readOnly value={apiKey.data.key} onFocus={(e) => e.target.select()} />
          </label>
          <div className="form-actions">
            <button className="btn" type="button" onClick={() => copyText(apiKey.data!.key, 'Main key')}>
              Copy key
            </button>
            <button className="btn btn-danger-ghost" type="button" onClick={requestNewApiKey} disabled={rotating}>
              {rotating ? 'Making…' : 'Make a new key'}
            </button>
            {apiKey.data.envKey && <span className="muted small">The container&apos;s API_KEY is also accepted.</span>}
          </div>
          <p className="muted small">
            A new key stops the old main key at once. Sign-ins are not affected, and named keys below
            keep working.
          </p>
        </>
      )}

      <h3 className="small">Named keys</h3>
      <p className="muted small">
        Give each app its own key with only the power it needs. A read-only key may only look. A
        search-and-request key may read and may add a book or monitor one, so another app can search
        and ask for books without acting as an administrator. A read/write key acts as an
        administrator.
      </p>
      <div className="field-row">
        <label className="field"><span>Name</span>
          <input className="input" value={tokenForm.name} placeholder="Discovery"
            onChange={(e) => setTokenForm({ ...tokenForm, name: e.target.value })}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addToken(); } }} />
        </label>
        <label className="field"><span>Scope</span>
          <select className="input" value={tokenForm.scope}
            onChange={(e) => setTokenForm({ ...tokenForm, scope: e.target.value })}>
            {TOKEN_SCOPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="form-actions">
        <button className="btn" type="button" onClick={addToken} disabled={busy || tokenForm.name.trim().length < 2}>
          Create key
        </button>
      </div>
      {tokens.error && <div className="alert alert-error">{tokens.error}</div>}
      {tokens.data && tokens.data.length > 0 && (
        <table className="table">
          <thead><tr><th>Name</th><th>Scope</th><th>Key</th><th>Last used</th><th /></tr></thead>
          <tbody>
            {tokens.data.map((token) => (
              <tr key={token.id}>
                <td className="cell-strong">{token.name}</td>
                <td>
                  <select className="input" value={token.scope}
                    aria-label={`Scope for ${token.name}`}
                    onChange={(e) => changeTokenScope(token, e.target.value)}>
                    {TOKEN_SCOPE_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                    {!TOKEN_SCOPE_OPTIONS.some((option) => option.value === token.scope) && (
                      <option value={token.scope}>{tokenScopeLabel(token.scope)}</option>
                    )}
                  </select>
                </td>
                <td>
                  {token.token ? (
                    <div className="form-actions">
                      <code>{shown[token.id] ? token.token : `${token.token.slice(0, 8)}…`}</code>
                      <button className="btn btn-sm" type="button"
                        onClick={() => setShown({ ...shown, [token.id]: !shown[token.id] })}>
                        {shown[token.id] ? 'Hide' : 'Show'}
                      </button>
                      <button className="btn btn-sm" type="button" onClick={() => copyText(token.token!, 'Key')}>
                        Copy
                      </button>
                    </div>
                  ) : (
                    <span className="muted small">Made before keys were saved — make a new one</span>
                  )}
                </td>
                <td className="muted small">{token.last_used_at ? relativeTime(token.last_used_at) : 'never'}</td>
                <td className="cell-actions">
                  <button className="btn btn-sm btn-danger-ghost" type="button" onClick={() => revokeToken(token)}>Revoke</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tokens.data && tokens.data.length === 0 && <p className="muted small">No named keys yet.</p>}
    </section>
  );
}

/**
 * Conversions & metadata: convert files across the shelf and run the two
 * library-wide metadata jobs, with progress and recent activity in one place.
 */
export function ConversionSettings() {
  const overview = useApi(() => api.conversions(), []);
  const [backfill, setBackfill] = useState<BackfillState | null>(null);
  const [refreshAll, setRefreshAll] = useState<RefreshAllState | null>(null);
  const [busy, setBusy] = useState('');
  const [converting, setConverting] = useState('');
  const [query, setQuery] = useState('');
  const [sourceFormat, setSourceFormat] = useState('');
  const tools = useApi(() => api.conversionTools(), []);

  // The jobs live in the database. Read them once on open so a job started
  // before this page loaded still shows its progress.
  useEffect(() => {
    api.backfillState().then(setBackfill).catch(() => {});
    api.refreshAllState().then(setRefreshAll).catch(() => {});
  }, []);

  useEffect(() => {
    if (!backfill?.running) return;
    const timer = setInterval(() => {
      api.backfillState()
        .then((next) => {
          setBackfill(next);
          if (!next.running) overview.reload();
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [backfill?.running]);

  useEffect(() => {
    if (!refreshAll?.running) return;
    const timer = setInterval(() => {
      api.refreshAllState()
        .then((next) => {
          setRefreshAll(next);
          if (!next.running) overview.reload();
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [refreshAll?.running]);

  const runBackfill = async () => {
    setBusy('backfill');
    try {
      setBackfill(await api.backfill());
      toast('Rewriting metadata in every book file — progress is below', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const cancelBackfill = async () => {
    try {
      setBackfill(await api.cancelBackfill());
      toast('Stopping after the current file', 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const runRefreshAll = async () => {
    setBusy('refreshAll');
    try {
      const next = await api.refreshAll();
      setRefreshAll(next);
      toast(next.skipped || 'Refreshing every book — progress is below', next.skipped ? 'info' : 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const stopRefreshAll = async () => {
    try {
      setRefreshAll(await api.cancelRefreshAll());
      toast('Stopping after the current book', 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const convertFile = async (file: ConversionFile, target: string) => {
    setConverting(`${file.fileId}-${target}`);
    try {
      const result = await api.convertBook(file.bookId, file.fileId, target);
      toast(`Converted to ${result.format.toUpperCase()} — ${result.name} added`, 'success');
      overview.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setConverting(''); }
  };

  const formats = overview.data?.formats || {};
  const formatNames = Object.keys(formats).sort();
  const files = (overview.data?.files || []).filter((file) => {
    if (sourceFormat && file.format !== sourceFormat) return false;
    const needle = query.trim().toLowerCase();
    if (!needle) return true;
    return `${file.title} ${file.author} ${file.name}`.toLowerCase().includes(needle);
  });
  const recent = overview.data?.recent || [];
  const eventLabel = (type: string) => (type === 'converted'
    ? 'Converted'
    : type === 'metadataFailed' ? 'Metadata failed' : 'Metadata');

  return (
    <div className="settings-form">
      <section className="panel">
        <div className="panel-title">
          <h2>Conversions</h2>
          <p className="muted small">
            Convert a book file to another format. The new file is added beside the original, and the original
            stays as it is. Text and images are kept; scripts and styling are dropped. EPUB, MOBI, AZW3, PDF, FB2,
            TXT, Markdown, HTML and CBZ files can be read without an external tool.
          </p>
          {tools.data && !tools.data.calibre && (
            <p className="muted small">
              Calibre is not installed. Built-in conversion is on; install Calibre (ebook-convert) to add PDF,
              MOBI and AZW3 output.
            </p>
          )}
          {tools.data?.calibre && (
            <p className="muted small">Calibre is installed: extra output formats are on.</p>
          )}
        </div>
        {formatNames.length > 0 && (
          <p className="small muted">
            Library formats: {formatNames.map((name) => `${name.toUpperCase()} (${formats[name]})`).join(' · ')}
          </p>
        )}
        <div className="conversion-filters">
          <label className="field"><span>Find a file</span>
            <input className="input" value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder="Title, author or file name" />
          </label>
          <label className="field"><span>Source format</span>
            <select className="input" value={sourceFormat} onChange={(e) => setSourceFormat(e.target.value)}>
              <option value="">All formats</option>
              {formatNames.map((name) => <option key={name} value={name}>{name.toUpperCase()}</option>)}
            </select>
          </label>
        </div>
        {overview.loading && !overview.data && <Loading />}
        {overview.error && <div className="alert alert-error">{overview.error}</div>}
        {overview.data && files.length === 0 && (
          <p className="muted small">
            {formatNames.length === 0
              ? 'No book files are on the shelf yet.'
              : (overview.data.files || []).length === 0
                ? 'Every file on the shelf already has the formats it can be converted to.'
                : 'No files match this filter.'}
          </p>
        )}
        {files.length > 0 && (
          <div className="table-wrap">
            <table className="table conversion-table">
              <thead><tr><th>Book</th><th>File</th><th>Size</th><th>Convert to</th></tr></thead>
              <tbody>
                {files.map((file) => (
                  <tr key={file.fileId}>
                    <td className="cell-title">
                      <div className="cell-strong">{file.title}</div>
                      <div className="muted small">{file.author}</div>
                    </td>
                    <td className="muted small">{file.format.toUpperCase()} · {file.name}</td>
                    <td className="muted">{formatBytes(file.size)}</td>
                    <td>
                      <span className="conversion-targets">
                        {file.targets.map((target) => (
                          <button key={target} className="btn btn-xs btn-ghost" type="button"
                            disabled={!!converting}
                            onClick={() => convertFile(file, target)}>
                            {converting === `${file.fileId}-${target}` ? 'Converting…' : target.toUpperCase()}
                          </button>
                        ))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-title">
          <h2>Metadata</h2>
          <p className="muted small">
            Rewrite metadata writes the library's title, author, series, date and description into every file
            that supports it. Refresh all metadata looks every book up again from the metadata sources. Both
            jobs can be cancelled and continue after a container restart.
          </p>
        </div>
        <div className="form-actions">
          <button className="btn" type="button" onClick={runBackfill} disabled={!!busy || backfill?.running}>
            {backfill?.running ? 'Rewriting metadata…' : 'Rewrite metadata in all files'}
          </button>
          {backfill?.running && (
            <button className="btn btn-danger-ghost" type="button" onClick={cancelBackfill}
              disabled={backfill.cancelRequested}>
              {backfill.cancelRequested ? 'Stopping…' : 'Cancel'}
            </button>
          )}
          <button className="btn" type="button" onClick={runRefreshAll}
            disabled={!!busy || refreshAll?.running || backfill?.running}>
            {refreshAll?.running ? 'Refreshing books…' : 'Refresh all metadata'}
          </button>
          {refreshAll?.running && (
            <button className="btn btn-danger-ghost" type="button" onClick={stopRefreshAll}
              disabled={refreshAll.cancelRequested}>
              {refreshAll.cancelRequested ? 'Stopping…' : 'Cancel'}
            </button>
          )}
        </div>
        {backfill && (backfill.running || backfill.total > 0) && (
          <p className="small muted">
            Metadata rewrite: {backfill.done}/{backfill.total} done · {backfill.embedded} written · {backfill.failed} failed
            {backfill.state && backfill.state !== 'running' ? ` · ${backfill.state}` : ''}
            {backfill.lastError ? ` · ${backfill.lastError}` : ''}
          </p>
        )}
        {refreshAll && (refreshAll.running || refreshAll.total > 0) && (
          <p className="small muted">
            Book refresh: {refreshAll.done}/{refreshAll.total} done · {refreshAll.updated} refreshed ·{' '}
            {refreshAll.failed} failed
            {refreshAll.state && refreshAll.state !== 'running' ? ` · ${refreshAll.state}` : ''}
            {refreshAll.lastError ? ` · ${refreshAll.lastError}` : ''}
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Recent activity</h2>
        <p className="muted small">The latest conversions and metadata jobs.</p>
        {overview.loading && !overview.data && <Loading />}
        {overview.data && recent.length === 0 && <p className="muted small">No conversions or metadata jobs yet.</p>}
        {recent.length > 0 && (
          <div className="history-list">
            {recent.map((item) => (
              <div key={item.id} className="history-row">
                <span className={`history-dot history-${item.event_type}`} />
                <div className="history-main">
                  <div>
                    <span className="link-strong">{eventLabel(item.event_type)}</span>{' '}
                    <span className="muted small">{item.title}{item.message ? ` · ${item.message}` : ''}</span>
                  </div>
                </div>
                <span className="muted small">{relativeTime(item.created_at)}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function MaintenanceSettings() {
  const settings = useApi(() => api.settings(), []);
  const status = useApi(() => api.systemStatus(), []);
  const backups = useApi(() => api.backups(), []);
  const duplicates = useApi(() => api.duplicates(), []);
  const series = useApi(() => api.seriesGaps(), []);
  const indexers = useApi(() => api.indexers(), []);
  const [checks, setChecks] = useState<Record<string, { exists: boolean; writable: boolean }>>({});
  const [backupChecks, setBackupChecks] = useState<Record<string, BackupCheck>>({});
  const [restoring, setRestoring] = useState('');
  const [busy, setBusy] = useState('');
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [createMissing, setCreateMissing] = useState(true);
  const [seriesResult, setSeriesResult] = useState<SeriesRepairResult | null>(null);
  const [token, setToken] = useState('');
  const [backupForm, setBackupForm] = useState({ backupFolder: '', backupKeep: '7', backupIntervalHours: '24' });
  const [mergePrefs, setMergePrefs] = useState<Record<string, {
    keepId: number; fillMissing: boolean; keepExtraFiles: boolean; deleteFiles: boolean;
  }>>({});
  const [mergingKey, setMergingKey] = useState('');

  useEffect(() => {
    if (!settings.data) return;
    setToken(settings.data.opdsToken || '');
    setBackupForm({
      backupFolder: settings.data.backupFolder || '',
      backupKeep: settings.data.backupKeep || '7',
      backupIntervalHours: settings.data.backupIntervalHours || '24',
    });
  }, [settings.data]);

  if (settings.loading && !settings.data) return <Loading />;
  const info: SystemStatus | null = status.data;

  const checkPaths = async () => {
    const targets = [settings.data?.rootFolder, settings.data?.downloadsFolder]
      .filter((value): value is string => !!value);
    try {
      const results = await Promise.all(targets.map(async (target) => [target, await api.pathCheck(target)] as const));
      setChecks(Object.fromEntries(results.map(([target, result]) =>
        [target, { exists: result.exists, writable: result.writable }])));
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const runScan = async () => {
    setBusy('scan');
    try {
      const result = await api.scanLibrary(createMissing);
      setScan(result);
      toast(`Scanned ${result.scanned}: ${result.adopted} adopted, ${result.created} added`,
        result.adopted || result.created ? 'success' : 'info');
      status.reload();
      duplicates.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const runOrganise = async () => {
    setBusy('organise');
    try {
      const result = await api.organizeAll();
      toast(`Renamed ${result.moved} of ${result.checked} file${result.checked === 1 ? '' : 's'}`,
        result.failed.length ? 'error' : 'success');
      status.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const repairSeries = async () => {
    setBusy('series');
    try {
      const result = await api.seriesRepair();
      setSeriesResult(result);
      toast(result.updated
        ? `Filled in ${result.updated} series${result.remaining ? `, ${result.remaining} still to check` : ''}`
        : 'No new series found in this pass', result.updated ? 'success' : 'info');
      status.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const rotateToken = async (clear: boolean) => {
    try {
      const result = await api.opdsToken(clear);
      setToken(result.token);
      toast(clear ? 'OPDS disabled' : 'OPDS token generated', 'success');
      settings.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const saveBackupSettings = async () => {
    setBusy('backup-settings');
    try {
      await api.updateSettings(backupForm);
      toast('Backup settings saved', 'success');
      settings.reload();
      backups.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const runBackupNow = async () => {
    setBusy('backup');
    try {
      const result = await api.runBackup();
      toast(result.skipped ? result.skipped : `Backup written (${formatBytes(result.size || 0)})`,
        result.skipped ? 'info' : 'success');
      backups.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const checkBackup = async (name: string) => {
    try {
      const result = await api.verifyBackup(name);
      setBackupChecks({ ...backupChecks, [name]: result });
      toast(result.ok ? `Verified — ${result.books} books inside` : `Not usable: ${result.error}`,
        result.ok ? 'success' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const restoreBackupFile = async (name: string) => {
    if (!confirm(`Replace the live library with ${name}?`)) return;
    if (!confirm('The database in use now is saved first as a pre-restore copy. Continue?')) return;
    setRestoring(name);
    try {
      const result = await api.restoreBackup(name);
      toast(`Restored ${result.file} (${result.books} books). Reloading…`, 'success');
      // The restored copy has its own sessions; sign in again on whatever it holds.
      setTimeout(() => { window.location.href = '/'; }, 1500);
    } catch (err) {
      toast((err as Error).message, 'error');
      setRestoring('');
    }
  };

  const reenableIndexer = async (id: number) => {
    try {
      await api.updateIndexer(id, { enabled: true });
      toast('Indexer enabled again', 'success');
      indexers.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const removeDuplicate = async (id: number) => {
    if (!confirm(`Remove book #${id}? The row goes; its file stays on disk.`)) return;
    try {
      await api.deleteBook(id, false);
      toast('Duplicate removed', 'success');
      duplicates.reload();
      status.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const prefsFor = (group: DuplicateGroup) => {
    const saved = mergePrefs[group.key];
    return {
      keepId: saved?.keepId ?? group.keepId,
      fillMissing: saved?.fillMissing ?? true,
      keepExtraFiles: saved?.keepExtraFiles ?? true,
      deleteFiles: saved?.deleteFiles ?? false,
    };
  };

  const updateMerge = (group: DuplicateGroup, patch: Partial<{
    keepId: number; fillMissing: boolean; keepExtraFiles: boolean; deleteFiles: boolean;
  }>) => {
    setMergePrefs((prev) => {
      const saved = prev[group.key];
      const current = {
        keepId: saved?.keepId ?? group.keepId,
        fillMissing: saved?.fillMissing ?? true,
        keepExtraFiles: saved?.keepExtraFiles ?? true,
        deleteFiles: saved?.deleteFiles ?? false,
      };
      return { ...prev, [group.key]: { ...current, ...patch } };
    });
  };

  const mergeGroup = async (group: DuplicateGroup) => {
    const prefs = prefsFor(group);
    const mergeIds = group.books.filter((book) => book.id !== prefs.keepId).map((book) => book.id);
    if (!mergeIds.length) return;
    if (!confirm(`Merge ${mergeIds.length} duplicate${mergeIds.length === 1 ? '' : 's'} into “${group.title}” (#${prefs.keepId})? Extra rows are removed; files are kept unless you choose to delete them.`)) return;
    setMergingKey(group.key);
    try {
      const result = await api.mergeDuplicates({
        keepId: prefs.keepId,
        mergeIds,
        fillMissing: prefs.fillMissing,
        keepExtraFiles: prefs.keepExtraFiles,
        deleteFiles: !prefs.keepExtraFiles && prefs.deleteFiles,
      });
      const parts = [`Merged ${result.merged} duplicate${result.merged === 1 ? '' : 's'}`];
      if (result.movedFiles) parts.push(`moved ${result.movedFiles} file${result.movedFiles === 1 ? '' : 's'}`);
      if (result.deletedFiles) parts.push(`deleted ${result.deletedFiles} file${result.deletedFiles === 1 ? '' : 's'}`);
      toast(parts.join(' · '), 'success');
      duplicates.reload();
      status.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setMergingKey(''); }
  };

  const searchSeries = async (gap: SeriesGap) => {
    setBusy(`series-${gap.name}`);
    try {
      const result = await api.searchSeries(gap.name, gap.author);
      toast(result.checked
        ? `Searched ${result.checked}: grabbed ${result.grabbed}, ${result.notFound} without a release`
        : 'Nothing in this series is missing and monitored',
        result.grabbed ? 'success' : 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const opdsUrl = `${window.location.origin}/opds`;

  return (
    <div className="settings-form">
      <section className="panel">
        <h2>Status</h2>
        {!info && <Loading label="Reading status…" />}
        {info && (
          <>
            <dl className="detail-list">
              <div><dt>Version</dt><dd>{info.version}</dd></div>
              <div><dt>Library</dt><dd>{info.library.books} books · {info.library.files} files · {info.library.authors} authors</dd></div>
              <div><dt>Database</dt><dd>{formatBytes(info.database.size)} at {info.database.path}</dd></div>
              {info.disk && <div><dt>Disk free</dt><dd>{formatBytes(info.disk.free)} of {formatBytes(info.disk.total)}</dd></div>}
              <div><dt>Queue</dt><dd>{info.queue.active} active · {info.queue.failed} failed{info.queue.stuck ? ` · ${info.queue.stuck} stuck` : ''}</dd></div>
              <div><dt>Blocklist</dt><dd>{info.library.blocklisted} release{info.library.blocklisted === 1 ? '' : 's'} blocked</dd></div>
              <div><dt>Last backup</dt><dd>{info.lastBackupAt ? relativeTime(info.lastBackupAt) : 'never'}</dd></div>
            </dl>
            {info.recentProblems.length > 0 && (
              <div className="section-gap">
                <h3 className="small muted">Recent problems</h3>
                <div className="history-list">
                  {info.recentProblems.map((problem, index) => (
                    <div key={`${problem.created_at}-${index}`} className="history-row">
                      <span className="history-dot history-downloadFailed" />
                      <div className="history-main">
                        <div><span className="link-strong">{problem.title}</span>{' '}
                          <span className="muted small">{problem.message}</span></div>
                      </div>
                      <span className="muted small">{relativeTime(problem.created_at)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="panel">
        <h2>Paths</h2>
        <p className="muted small">Confirms the container can actually see and write the folders it is configured to use.</p>
        <div className="form-actions">
          <button className="btn" type="button" onClick={checkPaths}>Check folders</button>
        </div>
        {Object.entries(checks).map(([target, result]) => (
          <p key={target} className="small">
            <code>{target}</code>{' '}
            <span className={result.exists && result.writable ? 'text-ok' : 'text-danger'}>
              {!result.exists ? 'missing' : result.writable ? 'writable' : 'not writable'}
            </span>
          </p>
        ))}
      </section>

      <section className="panel">
        <h2>Library files</h2>
        <p className="muted small">
          Scan adopts books that are already in the library folder, and can create unmonitored rows for files it has
          never seen. Rename applies the naming template to every file on the shelf. Metadata rewrite and refresh
          are in Conversions &amp; metadata.
        </p>
        <label className="field checkline">
          <input type="checkbox" checked={createMissing} onChange={(e) => setCreateMissing(e.target.checked)} />
          <span>Create books for files the library does not know</span>
        </label>
        <div className="form-actions">
          <button className="btn" type="button" onClick={runScan} disabled={!!busy}>
            {busy === 'scan' ? 'Scanning…' : 'Scan library'}
          </button>
          <button className="btn" type="button" onClick={runOrganise} disabled={!!busy}>
            {busy === 'organise' ? 'Renaming…' : 'Rename all files'}
          </button>
          <button className="btn" type="button" onClick={repairSeries} disabled={!!busy}
            title="Ask about every author that still has a book without a series">
            {busy === 'series' ? 'Finding series…' : 'Find series'}
          </button>
        </div>
        {scan && (
          <p className="small">
            Scanned {scan.scanned} file{scan.scanned === 1 ? '' : 's'}: {scan.adopted} adopted, {scan.created} new,{' '}
            {scan.skipped} already known, {scan.unmatched.length} unmatched.
          </p>
        )}
        {seriesResult && (
          <p className="small muted">
            Series: {seriesResult.updated} filled in from {seriesResult.checked} checked
            {seriesResult.authors ? ` across ${seriesResult.authors} author${seriesResult.authors === 1 ? '' : 's'}` : ''}
            {seriesResult.remaining ? ` · ${seriesResult.remaining} still to check` : ''}
            {seriesResult.failed ? ` · stopped early (${seriesResult.failed} lookup failed)` : ''}
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Backups</h2>
        <p className="muted small">
          A scheduled copy of the database, pruned to the newest {backups.data?.keep ?? 7}. Leave the folder empty to
          keep them under the data volume.
        </p>
        {(backups.data?.warnings || []).map((warning) => (
          <p key={warning} className="alert alert-warn small">{warning}</p>
        ))}
        <div className="field-row">
          <label className="field"><span>Folder</span>
            <input className="input" value={backupForm.backupFolder}
              onChange={(e) => setBackupForm({ ...backupForm, backupFolder: e.target.value })}
              placeholder={backups.data?.folder || '/data/backups'} />
          </label>
          <label className="field"><span>Keep</span>
            <input className="input" type="number" min={1} max={100} value={backupForm.backupKeep}
              onChange={(e) => setBackupForm({ ...backupForm, backupKeep: e.target.value })} />
          </label>
          <label className="field"><span>Every (hours, 0 = off)</span>
            <input className="input" type="number" min={0} value={backupForm.backupIntervalHours}
              onChange={(e) => setBackupForm({ ...backupForm, backupIntervalHours: e.target.value })} />
          </label>
        </div>
        <div className="form-actions">
          <button className="btn" type="button" onClick={saveBackupSettings} disabled={!!busy}>Save backup settings</button>
          <button className="btn" type="button" onClick={runBackupNow} disabled={!!busy}>
            {busy === 'backup' ? 'Backing up…' : 'Back up now'}
          </button>
          <a className="btn btn-ghost" href={systemBackupUrl}>Download a copy</a>
        </div>
        <p className="small muted">
          {backups.data?.lastBackupAt ? `Last backup ${relativeTime(backups.data.lastBackupAt)}` : 'No backup written yet.'}
          {backups.data?.lastError ? ` · ${backups.data.lastError}` : ''}
        </p>
        {backups.data && backups.data.files.length > 0 && (
          <table className="table">
            <thead><tr><th>File</th><th>Size</th><th>Written</th><th /></tr></thead>
            <tbody>
              {backups.data.files.slice(0, 5).map((file) => {
                const check = backupChecks[file.name];
                return (
                  <tr key={file.name}>
                    <td className="cell-title">
                      {file.name}
                      {check && (
                        <div className="small">{check.ok
                          ? <span className="text-ok">verified · {check.books} books</span>
                          : <span className="text-danger">unusable: {check.error}</span>}</div>
                      )}
                    </td>
                    <td className="muted">{formatBytes(file.size)}</td>
                    <td className="muted">{relativeTime(file.modifiedAt)}</td>
                    <td className="cell-actions">
                      <button className="btn btn-sm btn-ghost" onClick={() => checkBackup(file.name)}>Check</button>
                      <button className="btn btn-sm btn-danger-ghost" onClick={() => restoreBackupFile(file.name)}
                        disabled={!!restoring}>
                        {restoring === file.name ? 'Restoring…' : 'Restore'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {backups.data && backups.data.safety.length > 0 && (
          <p className="small muted">
            Safety copies kept from restores: {backups.data.safety.slice(0, 3).join(', ')}
            {backups.data.safety.length > 3 ? ` and ${backups.data.safety.length - 3} more` : ''}.
          </p>
        )}
      </section>

      <section className="panel">
        <h2>Indexer health</h2>
        {indexers.loading && <Loading />}
        {indexers.data && indexers.data.length === 0 && <p className="muted small">No indexers configured.</p>}
        {indexers.data && indexers.data.length > 0 && (
          <table className="table">
            <thead><tr><th>Indexer</th><th>Last success</th><th>Status</th><th /></tr></thead>
            <tbody>
              {indexers.data.map((indexer) => (
                <tr key={indexer.id}>
                  <td className="cell-strong">{indexer.name}</td>
                  <td className="muted">{indexer.last_ok_at ? relativeTime(indexer.last_ok_at) : 'never'}</td>
                  <td className="small">
                    {indexer.quarantined_at
                      ? <span className="text-danger">{indexer.quarantine_reason || 'Switched off after repeated failures'}</span>
                      : indexer.last_error
                        ? <span className="text-danger">{indexer.fail_count} fail{indexer.fail_count === 1 ? '' : 's'} · {indexer.last_error}</span>
                        : <span className="text-ok">healthy</span>}
                  </td>
                  <td className="cell-actions">
                    {indexer.quarantined_at && indexer.id && (
                      <button className="btn btn-sm" onClick={() => reenableIndexer(indexer.id!)}>Re-enable</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <h2>Duplicates</h2>
        <p className="muted small">Two rows for one book, or one file claimed by two rows. Keep the row that has the file.</p>
        {duplicates.loading && <Loading />}
        {duplicates.data && duplicates.data.length === 0 && <p className="muted small">No duplicates found.</p>}
        {duplicates.data?.map((group) => {
          const prefs = prefsFor(group);
          return (
            <div key={group.key} className="section-gap duplicate-group">
              <div className="small">
                <span className="link-strong">{group.title}</span> <span className="muted">· {group.author}</span>
              </div>
              {group.books.map((book) => (
                <div key={book.id} className="history-row duplicate-row">
                  <input type="radio" name={`keep-${group.key}`} checked={prefs.keepId === book.id}
                    onChange={() => updateMerge(group, { keepId: book.id })}
                    aria-label={`Keep book #${book.id}`} />
                  <span className="muted small">#{book.id}</span>
                  <div className="history-main small">
                    {book.id === prefs.keepId && <span className="link-strong">Keep</span>}{' '}
                    {book.hasFile ? <span className="text-ok">has file</span> : <span className="muted">no file</span>}
                    {book.format && <span className="muted"> · {book.format.toUpperCase()}</span>}
                    {book.path && <span className="muted"> · {book.path}</span>}
                  </div>
                  {book.id !== group.keepId && book.id !== prefs.keepId && (
                    <button className="btn btn-sm btn-danger-ghost" type="button"
                      onClick={() => removeDuplicate(book.id)}>
                      Remove row
                    </button>
                  )}
                </div>
              ))}
              <div className="duplicate-merge-options">
                <label className="checkline small">
                  <input type="checkbox" checked={prefs.fillMissing}
                    onChange={(e) => updateMerge(group, { fillMissing: e.target.checked })} />
                  <span>Fill blank fields from the other book</span>
                </label>
                <label className="checkline small">
                  <input type="checkbox" checked={prefs.keepExtraFiles}
                    onChange={(e) => updateMerge(group, { keepExtraFiles: e.target.checked })} />
                  <span>Keep extra files and formats</span>
                </label>
                {!prefs.keepExtraFiles && (
                  <label className="checkline small">
                    <input type="checkbox" checked={prefs.deleteFiles}
                      onChange={(e) => updateMerge(group, { deleteFiles: e.target.checked })} />
                    <span>Delete files that are not kept</span>
                  </label>
                )}
                <button className="btn btn-sm btn-primary" type="button"
                  disabled={mergingKey === group.key || group.books.length < 2}
                  onClick={() => mergeGroup(group)}>
                  {mergingKey === group.key ? 'Merging…' : `Merge into #${prefs.keepId}`}
                </button>
              </div>
            </div>
          );
        })}
      </section>

      <section className="panel">
        <h2>Series gaps</h2>
        <p className="muted small">Volume numbers missing between the books you own.</p>
        {series.loading && <Loading />}
        {series.data && series.data.length === 0 && <p className="muted small">No series information yet.</p>}
        {series.data?.filter((gap) => gap.missing.length > 0).map((gap) => (
          <div key={`${gap.name}-${gap.author}`} className="section-gap">
            <div className="small">
              <span className="link-strong">{gap.name}</span>{' '}
              <span className="muted">· {gap.author} · {gap.owned}/{gap.total} owned · missing {gap.missing.join(', ')}</span>
            </div>
            <button className="btn btn-sm" type="button" onClick={() => searchSeries(gap)} disabled={!!busy}>
              Search missing
            </button>
          </div>
        ))}
      </section>

      <section className="panel">
        <h2>OPDS catalogue</h2>
        <p className="muted small">
          Point an e-reader at this address. When a token is set, use it as the password (any username works),
          or append <code>?token=…</code>.
        </p>
        <p className="small"><code>{opdsUrl}</code></p>
        <p className="small muted">{token ? `Token: ${token}` : 'No token set — OPDS is off.'}</p>
        <div className="form-actions">
          <button className="btn" type="button" onClick={() => rotateToken(false)}>New token</button>
          {token && <button className="btn btn-danger-ghost" type="button" onClick={() => rotateToken(true)}>Disable OPDS</button>}
        </div>
      </section>
    </div>
  );
}

export function NotificationSettings() {
  const { data, error, loading, reload } = useApi(() => api.settings(), []);
  const [form, setForm] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  useEffect(() => { if (data) setForm(data); }, [data]);
  if (loading || !form) return error ? <div className="alert alert-error">{error}</div> : <Loading />;

  const set = (key: keyof Settings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: event.target.value });
  const toggle = (key: keyof Settings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: event.target.checked ? 'true' : 'false' });

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.updateSettings(form);
      toast('Notification settings saved', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const sendTest = async () => {
    setTesting(true);
    try {
      const result = await api.testNotification();
      const parts = Object.entries(result.results).map(([channel, outcome]) => `${channel}: ${outcome}`);
      toast(parts.join(' · '), result.ok ? 'success' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setTesting(false); }
  };

  return (
    <form className="settings-form" onSubmit={save}>
      <section className="panel">
        <h2>Which events notify</h2>
        <label className="field checkline">
          <input type="checkbox" checked={form.notifyOnGrab === 'true'} onChange={toggle('notifyOnGrab')} />
          <span>Release grabbed</span>
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.notifyOnImport === 'true'} onChange={toggle('notifyOnImport')} />
          <span>Book imported</span>
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.notifyOnUpgrade === 'true'} onChange={toggle('notifyOnUpgrade')} />
          <span>Edition upgraded</span>
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.notifyOnFailure === 'true'} onChange={toggle('notifyOnFailure')} />
          <span>Download failed</span>
        </label>
      </section>

      <section className="panel">
        <h2>Webhook</h2>
        <label className="field">
          <span>Webhook URL</span>
          <input className="input" value={form.notifyWebhook} onChange={set('notifyWebhook')}
            placeholder="https://ntfy.sh/my-shelfarr" />
          <small className="muted">
            Receives a JSON POST on the events above. Anything that accepts a webhook works — ntfy,
            Discord, Home Assistant, or your own script.
          </small>
        </label>
      </section>

      <section className="panel">
        <h2>Email</h2>
        <p className="muted small">Used for notifications and for sending books to a Kindle.</p>
        <div className="field-row">
          <label className="field"><span>SMTP host</span>
            <input className="input" value={form.smtpHost} onChange={set('smtpHost')} placeholder="smtp.gmail.com" />
          </label>
          <label className="field"><span>Port</span>
            <input className="input" type="number" value={form.smtpPort} onChange={set('smtpPort')} />
          </label>
        </div>
        <div className="field-row">
          <label className="field"><span>Username</span>
            <input className="input" value={form.smtpUser} onChange={set('smtpUser')} />
          </label>
          <label className="field"><span>Password</span>
            <input className="input" type="password" value={form.smtpPass} onChange={set('smtpPass')} />
          </label>
        </div>
        <label className="field"><span>From address</span>
          <input className="input" value={form.smtpFrom} onChange={set('smtpFrom')} placeholder="shelfarr@example.com" />
        </label>
        <label className="field"><span>Notify this address</span>
          <input className="input" value={form.notifyEmail} onChange={set('notifyEmail')} placeholder="optional" />
        </label>
        <label className="field"><span>Kindle address</span>
          <input className="input" value={form.kindleEmail} onChange={set('kindleEmail')} placeholder="name@kindle.com" />
          <small className="muted">
            Add the From address to Amazon’s approved sender list first, or the book is silently dropped.
          </small>
        </label>
      </section>

      <div className="form-actions">
        <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
        <button className="btn" type="button" onClick={sendTest} disabled={testing}>
          {testing ? 'Sending…' : 'Send test notification'}
        </button>
      </div>
    </form>
  );
}

export function UserSettings() {
  const { data, error, loading, reload } = useApi(() => api.users(), []);
  const [form, setForm] = useState({ email: '', username: '', password: '', role: 'user' });
  const [busy, setBusy] = useState(false);
  const [roleBusy, setRoleBusy] = useState<number | null>(null);

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.createUser(form);
      toast(`Added ${form.username}`, 'success');
      setForm({ email: '', username: '', password: '', role: 'user' });
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  const remove = async (user: UserAccount) => {
    if (!confirm(`Delete the account ${user.username}?`)) return;
    try { await api.deleteUser(user.id); toast('Account deleted', 'success'); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  /** Promotes a viewer or demotes an administrator, without a new account. */
  const changeRole = async (user: UserAccount, role: 'admin' | 'user') => {
    if (role === user.role) return;
    if (role === 'user' && user.role === 'admin'
      && !confirm(`Make ${user.username} a viewer? They lose access to settings, indexers and accounts.`)) {
      reload();
      return;
    }
    setRoleBusy(user.id);
    try {
      await api.updateUserRole(user.id, role);
      toast(`${user.username} is now ${role === 'admin' ? 'an administrator' : 'a viewer'}`, 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRoleBusy(null); reload(); }
  };

  const reset = async (user: UserAccount) => {
    const password = prompt(`New password for ${user.username} (at least 6 characters)`);
    if (!password) return;
    try { await api.resetPassword(user.id, password); toast('Password updated', 'success'); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <>
      <div className="panel panel-flush">
        <div className="panel-head">
          <div>
            <h2>Accounts</h2>
            <p className="muted small">
              Everyone who signs in sees the whole library. Administrators can also change settings, indexers and accounts.
            </p>
          </div>
        </div>
        {loading && <Loading />}
        {error && <div className="alert alert-error">{error}</div>}
        <table className="table accounts-table">
          <thead><tr><th>Username</th><th>Email</th><th>Role</th><th /></tr></thead>
          <tbody>
            {(data || []).map((user) => (
              <tr key={user.id}>
                <td className="cell-strong">{user.username}</td>
                <td className="muted">{user.email}</td>
                <td>
                  <select
                    className="input role-select"
                    value={user.role}
                    aria-label={`Role for ${user.username}`}
                    disabled={roleBusy === user.id}
                    onChange={(e) => changeRole(user, e.target.value as 'admin' | 'user')}
                  >
                    <option value="user">User</option>
                    <option value="admin">Administrator</option>
                  </select>
                </td>
                <td className="cell-actions">
                  <button className="btn btn-sm btn-ghost" onClick={() => reset(user)}>Reset password</button>
                  <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(user)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <form className="panel settings-form" onSubmit={add}>
        <h2>Add an account</h2>
        <div className="field-row">
          <label className="field"><span>Username</span>
            <input className="input" required value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })} />
          </label>
          <label className="field"><span>Email</span>
            <input className="input" type="email" required value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </label>
        </div>
        <div className="field-row">
          <label className="field"><span>Password</span>
            <input className="input" type="password" required minLength={6} value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })} />
          </label>
          <label className="field"><span>Role</span>
            <select className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="user">User</option>
              <option value="admin">Administrator</option>
            </select>
          </label>
        </div>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? 'Adding…' : 'Add account'}</button>
        </div>
      </form>
    </>
  );
}
