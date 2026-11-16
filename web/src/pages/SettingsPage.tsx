import { useEffect, useState } from 'react';
import { api, relativeTime } from '../lib/api';
import type {
  DownloadClient, ImportListPreview, ImportListPreviewItem, ImportListResult, ImportSource, Indexer, NotificationTarget, NotificationType,
  MetadataProfile, PathMapping, QualityProfile, RootFolder, Settings,
} from '../lib/api';
import { Loading, Modal, toast, useApi } from '../components/ui';
import { TagPicker } from '../components/TagPicker';
import { MatchingSettings, MetadataProfileModal, QualityProfileModal } from './ProfileModals';
import { MaintenanceSettings, NotificationSettings, UserSettings } from './SettingsSections';

export default function SettingsPage() {
  const [tab, setTab] = useState<'media' | 'profiles' | 'indexers' | 'clients' | 'calibre' | 'notifications' | 'tags' | 'general' | 'system'>('media');
  const me = useApi(() => api.me(), []);

  if (me.data && me.data.user.role !== 'admin') {
    return (
      <div className="page">
        <header className="page-header">
          <div>
            <h1>Settings</h1>
            <p className="muted small">Library paths, indexers and download clients.</p>
          </div>
        </header>
        <div className="alert">
          Settings are read-only for viewer accounts. Sign in as an administrator to change them.
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Settings</h1>
          <p className="muted small">Library paths, indexers and download clients.</p>
        </div>
      </header>

      <PathNotice />
      <div className="tabs">
        <button className={tab === 'media' ? 'tab active' : 'tab'} onClick={() => setTab('media')}>Media Management</button>
        <button className={tab === 'profiles' ? 'tab active' : 'tab'} onClick={() => setTab('profiles')}>Profiles</button>
        <button className={tab === 'indexers' ? 'tab active' : 'tab'} onClick={() => setTab('indexers')}>Indexers</button>
        <button className={tab === 'clients' ? 'tab active' : 'tab'} onClick={() => setTab('clients')}>Download Clients</button>
        <button className={tab === 'calibre' ? 'tab active' : 'tab'} onClick={() => setTab('calibre')}>Calibre</button>
        <button className={tab === 'notifications' ? 'tab active' : 'tab'} onClick={() => setTab('notifications')}>Notifications</button>
        <button className={tab === 'tags' ? 'tab active' : 'tab'} onClick={() => setTab('tags')}>Tags</button>
        <button className={tab === 'general' ? 'tab active' : 'tab'} onClick={() => setTab('general')}>General</button>
        <button className={tab === 'system' ? 'tab active' : 'tab'} onClick={() => setTab('system')}>System</button>
      </div>

      {tab === 'media' && (
        <>
          <RootFolders />
          <GeneralSettings part="media" />
        </>
      )}
      {tab === 'profiles' && (
        <>
          <GeneralSettings part="profiles" />
          <QualityProfiles />
          <MetadataProfiles />
          <MatchingSettings />
          <ReleaseProfiles />
        </>
      )}
      {tab === 'indexers' && (
        <>
          <IndexerSettings />
          <ImportLists />
        </>
      )}
      {tab === 'clients' && (
        <>
          <GeneralSettings part="downloads" />
          <ClientSettings />
          <PathMappings />
        </>
      )}
      {tab === 'calibre' && <CalibreSettings />}
      {tab === 'notifications' && (
        <>
          <NotificationSettings />
          <NotificationTargets />
        </>
      )}
      {tab === 'tags' && <TagsSettings />}
      {tab === 'general' && (
        <>
          <GeneralSettings part="general" />
          <UserSettings />
        </>
      )}
      {tab === 'system' && <MaintenanceSettings />}
    </div>
  );
}

function PathNotice() {
  const settings = useApi(() => api.settings(), []);
  if (!settings.data?.pathNotice || settings.data.pathNoticeSeen === 'true') return null;
  return (
    <div className="alert">
      <p>{settings.data.pathNotice}</p>
      <button className="btn btn-sm" type="button" onClick={async () => {
        await api.updateSettings({ pathNoticeSeen: 'true' });
        settings.reload();
      }}>Dismiss</button>
    </div>
  );
}

function PermissionsNote() {
  const health = useApi(() => api.health(), []);
  const folder = health.data?.persistence?.data;
  return (
    <section className="panel">
      <h2>Permissions</h2>
      <p className="muted small">
        Covers and file metadata are written by the user running this container.
        {folder ? ` ${folder.path} is ${folder.writable ? 'writable' : 'not writable'}.` : ''}
      </p>
    </section>
  );
}

function GeneralSettings({ part }: { part: 'media' | 'profiles' | 'downloads' | 'general' }) {
  const { data, error, loading } = useApi(() => api.settings(), []);
  const [form, setForm] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const automation = useApi(() => api.automation(), []);
  const [running, setRunning] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const apiKey = useApi(() => api.apiKey(), []);
  const [copying, setCopying] = useState(false);
  const [rotating, setRotating] = useState(false);

  useEffect(() => { if (data) setForm(data); }, [data]);

  if (loading || !form) return error ? <div className="alert alert-error">{error}</div> : <Loading />;

  const set = (key: keyof Settings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: event.target.value });

  const runNow = async () => {
    setRunning(true);
    try {
      const res = await api.runAutoSearch(5);
      if (res.skipped) toast(res.skipped, 'error');
      else toast(`Searched ${res.searched} book(s): ${res.grabbed} grabbed, ${res.notFound} without a release`,
        res.grabbed ? 'success' : 'info');
      automation.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRunning(false); }
  };

  /** One batch of the scheduled bibliography refresh, on demand. */
  const refreshAuthors = async () => {
    setRefreshing(true);
    try {
      const res = await api.runAuthorRefresh();
      if (res.skipped) toast(res.skipped, 'info');
      else toast(res.added
        ? `Checked ${res.checked} author(s) and found ${res.added} new book(s)`
        : `Checked ${res.checked} author(s): nothing new`,
        res.added ? 'success' : 'info');
      automation.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRefreshing(false); }
  };

  const copyApiKey = async () => {
    const key = apiKey.data?.key;
    if (!key) return;
    setCopying(true);
    try {
      // The clipboard API needs a secure context; plain-HTTP LAN installs fall back.
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(key);
      } else {
        const field = document.createElement('textarea');
        field.value = key;
        document.body.appendChild(field);
        field.select();
        document.execCommand('copy');
        field.remove();
      }
      toast('API key copied', 'success');
    } catch {
      toast('Could not copy — select the key and copy it by hand', 'error');
    } finally { setCopying(false); }
  };

  const requestNewApiKey = async () => {
    if (!confirm('Request a new API key? The current key stops working immediately, so every app using it must be updated.')) return;
    setRotating(true);
    try {
      await api.rotateApiKey();
      apiKey.reload();
      toast('New API key generated', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setRotating(false); }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.updateSettings(form);
      toast('Settings saved', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  return (
    <form className="settings-form" onSubmit={save}>
      {part === 'downloads' && (
      <section className="panel">
        <h2>Downloads folder</h2>
        <label className="field">
          <span>Downloads folder</span>
          <input className="input" value={form.downloadsFolder} onChange={set('downloadsFolder')} />
          <small className="muted">Where clients put files before they are imported. Nothing already in the library is moved.</small>
        </label>
      </section>
      )}
      {part === 'media' && (
      <section className="panel">
        <h2>Naming and import</h2>
        <label className="field">
          <span>Import mode</span>
          <select className="input" value={form.importMode} onChange={(e) => setForm({ ...form, importMode: e.target.value })}>
            <option value="move">Move — the file leaves the downloads folder</option>
            <option value="hardlink">Hardlink — library and torrent share one file</option>
            <option value="copy">Copy — the download is kept, using twice the space</option>
          </select>
          <small className="muted">
            A hardlink lets a torrent keep seeding what it already has; it needs the downloads
            folder and the library on the same filesystem, and otherwise falls back to a move.
            Copy leaves the download in place even across disks.
          </small>
        </label>
        <label className="field">
          <span>File naming template</span>
          <input className="input" value={form.namingTemplate} onChange={set('namingTemplate')} />
          <small className="muted">Tokens: <code>{'{Author}'}</code> <code>{'{Title}'}</code> <code>{'{Year}'}</code> <code>{'{Format}'}</code>. Use <code>/</code> for subfolders.</small>
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.writeMetadata !== 'false'} onChange={(e) => setForm({ ...form, writeMetadata: e.target.checked ? 'true' : 'false' })} />
          <span>Write metadata to files</span>
        </label>
        <small className="muted">EPUB, MP3 and M4B tags are written after a match. Calibre is optional and does not have to be on.</small>
      </section>
      )}
      {part === 'profiles' && (
      <section className="panel">
        <h2>Preferred formats</h2>
        <label className="field">
          <span>Preferred formats</span>
          <input className="input" value={form.preferredFormat} onChange={set('preferredFormat')} />
          <small className="muted">Comma separated, best first. Releases in other formats are hidden from manual search.</small>
        </label>
        <label className="field">
          <span>Upgrade cutoff</span>
          <input className="input" value={form.cutoffFormat} onChange={set('cutoffFormat')} />
          <small className="muted">
            Automatic search replaces a file only when something better than this format appears.
            A shelf full of EPUBs with the cutoff set to <code>epub</code> is left alone.
          </small>
        </label>
      </section>
      )}

      {part === 'general' && (
      <>
      <section className="panel">
        <h2>Automation</h2>
        <label className="field">
          <span>Automatic search</span>
          <select className="input" value={form.autoSearch} onChange={(e) => setForm({ ...form, autoSearch: e.target.value })}>
            <option value="true">Enabled — search for missing monitored books</option>
            <option value="false">Disabled — only search manually</option>
          </select>
          <small className="muted">When enabled, missing monitored books are searched in the background and the best release in your preferred format is grabbed automatically.</small>
        </label>
        <div className="field-row">
          <label className="field">
            <span>Check for missing books every</span>
            <input className="input" type="number" min={5} value={form.autoSearchInterval} onChange={set('autoSearchInterval')} />
            <small className="muted">Minutes between automatic searches. Updates apply on the next run.</small>
          </label>
          <label className="field">
            <span>Re-search a book after</span>
            <input className="input" type="number" min={1} value={form.autoSearchRetryHours} onChange={set('autoSearchRetryHours')} />
            <small className="muted">Hours before a book with no release is searched again.</small>
          </label>
        </div>
        <div className="field-row">
          <label className="field">
            <span>When a download fails</span>
            <select className="input" value={form.failedDownloadBlocklist}
              onChange={(e) => setForm({ ...form, failedDownloadBlocklist: e.target.value })}>
              <option value="true">Blocklist that release</option>
              <option value="false">Leave it eligible for another grab</option>
            </select>
            <small className="muted">
              Applies when the downloader reports the release itself failed, including torrents.
              A client that cannot be reached is retried and is not blocklisted. SABnzbd and
              NZBGet also have the failed job removed.
            </small>
          </label>
          <label className="field">
            <span>Look for a replacement</span>
            <select className="input" value={form.failedDownloadRedownload}
              onChange={(e) => setForm({ ...form, failedDownloadRedownload: e.target.value })}>
              <option value="true">Search for a different release</option>
              <option value="false">Wait for the normal search interval</option>
            </select>
            <small className="muted">
              Only while automatic search is on. Stops after the attempt limit so a dead source
              cannot grab forever.
            </small>
          </label>
        </div>
        <div className="field-row">
          <label className="field">
            <span>RSS sync</span>
            <select className="input" value={form.rssSync} onChange={(e) => setForm({ ...form, rssSync: e.target.value })}>
              <option value="true">On — watch indexer feeds for wanted books</option>
              <option value="false">Off</option>
            </select>
            <small className="muted">Newznab, Torznab and Prowlarr. A recent release is grabbed only when its title and author match one monitored book.</small>
          </label>
          <label className="field">
            <span>RSS interval (minutes)</span>
            <input className="input" type="number" min={10} max={120} value={form.rssSyncInterval} onChange={set('rssSyncInterval')} />
            <small className="muted">10 to 120 minutes. Turn RSS off to stop the feed.</small>
          </label>
        </div>
        <label className="field">
          <span>Replacement attempts</span>
          <input className="input" type="number" min={1} max={10} value={form.failedDownloadLimit} onChange={set('failedDownloadLimit')} />
          <small className="muted">Failed downloads of one book before automatic replacement stops. The blocklist entries remain.</small>
        </label>
        <div className="field-row">
          <label className="field">
            <span>Refresh author catalogues</span>
            <select className="input" value={form.refreshIntervalHours}
              onChange={(e) => setForm({ ...form, refreshIntervalHours: e.target.value })}>
              <option value="0">Off — only when I press Refresh</option>
              <option value="12">Every 12 hours</option>
              <option value="24">Every day</option>
              <option value="72">Every 3 days</option>
              <option value="168">Every week</option>
            </select>
            <small className="muted">Checks monitored authors for newly published books, so Wanted and the calendar stay current.</small>
          </label>
        </div>
        <div className="automation-run">
          <button className="btn" type="button" onClick={refreshAuthors} disabled={refreshing}>
            {refreshing ? 'Refreshing…' : 'Refresh authors now'}
          </button>
          <span className="muted small">
            {automation.data?.authorRefresh?.lastRunAt
              ? `Last refresh ${relativeTime(automation.data.authorRefresh.lastRunAt)} · ${automation.data.authorRefresh.lastResult?.added ?? 0} new book(s)`
              : 'No scheduled refresh has run yet.'}
          </span>
        </div>

        <div className="automation-run">
          <button className="btn" type="button" onClick={runNow} disabled={running}>
            {running ? 'Searching…' : 'Run search now'}
          </button>
          <span className="muted small">
            {automation.data?.lastRunAt
              ? `Last run ${relativeTime(automation.data.lastRunAt)} · ${automation.data.lastResult?.grabbed ?? 0} grabbed · ${automation.data.lastResult?.notFound ?? 0} without a release`
              : 'No automatic search has run yet.'}
          </span>
        </div>
      </section>

      <section className="panel">
        <h2>API key</h2>
        <p className="muted small">
          Other apps — Prowlarr, dashboards, scripts — can use this key instead of a login. Send it as
          {' '}<code>X-Api-Key: …</code> or <code>Authorization: Bearer …</code>, to either <code>/api</code>
          {' '}or the Readarr-compatible <code>/api/v1</code>. It can read and write everything, so treat
          it like your password.
        </p>
        {apiKey.loading && !apiKey.data && <Loading label="Reading API key…" />}
        {apiKey.error && <div className="alert alert-error">{apiKey.error}</div>}
        {apiKey.data && (
          <>
            <label className="field">
              <span>Current key</span>
              <input className="input" readOnly value={apiKey.data.key} onFocus={(e) => e.target.select()} />
            </label>
            <div className="form-actions">
              <button className="btn" type="button" onClick={copyApiKey} disabled={copying}>
                {copying ? 'Copying…' : 'Copy key'}
              </button>
              <button className="btn btn-danger-ghost" type="button" onClick={requestNewApiKey} disabled={rotating}>
                {rotating ? 'Generating…' : 'Request a new key'}
              </button>
              {apiKey.data.envKey && <span className="muted small">The container&apos;s API_KEY is also accepted.</span>}
            </div>
            <p className="muted small">
              A new key stops the current one working immediately; sign-ins are not affected. Keys made
              under Maintenance are separate and stay valid.
            </p>
          </>
        )}
      </section>
      </>
      )}

      {part === 'media' && <PermissionsNote />}
      <div className="form-actions settings-savebar">
        <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
      </div>
    </form>
  );
}

const emptyIndexer: Indexer = {
  name: '', type: 'newznab', url: '', api_key: '', categories: '7000,7020', enabled: true, priority: 25, rss_enabled: true,
};

function IndexerSettings() {
  const { data, error, loading, reload } = useApi(() => api.indexers(), []);
  const [editing, setEditing] = useState<Indexer | null>(null);

  const remove = async (indexer: Indexer) => {
    if (!confirm(`Delete indexer "${indexer.name}"?`)) return;
    try { await api.deleteIndexer(indexer.id!); toast('Indexer deleted', 'success'); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  const test = async (indexer: Indexer) => {
    toast(`Testing ${indexer.name}…`);
    try {
      const res = await api.testIndexer(indexer.id ? { id: indexer.id } : indexer);
      toast(res.message, res.ok ? 'success' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <>
      <ProwlarrCard onSynced={reload} />

      <div className="panel panel-flush">
        <div className="panel-head">
          <div>
            <h2>Indexers</h2>
            <p className="muted small">Where Shelfarr looks for releases. Project Gutenberg is built in and needs no API key.</p>
          </div>
          <button className="btn btn-primary" onClick={() => setEditing({ ...emptyIndexer })}>+ Add indexer</button>
        </div>

        {loading && <Loading />}
        {error && <div className="alert alert-error">{error}</div>}

        <table className="table">
          <thead><tr><th>Name</th><th>Type</th><th>URL</th><th>Priority</th><th>Enabled</th><th /></tr></thead>
          <tbody>
            {(data || []).map((indexer) => (
              <tr key={indexer.id}>
                <td className="cell-strong">{indexer.name}{indexer.prowlarr_id ? <span className="chip">Prowlarr</span> : null}</td>
                <td><span className="chip">{indexer.type}</span></td>
                <td className="muted cell-title">{indexer.url || '—'}</td>
                <td className="muted">{indexer.priority}</td>
                <td><span className={indexer.enabled ? 'dot dot-on' : 'dot'} /></td>
                <td className="cell-actions">
                  <button className="btn btn-sm btn-ghost" onClick={() => test(indexer)}>Test</button>
                  <button className="btn btn-sm" onClick={() => setEditing(indexer)}>Edit</button>
                  <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(indexer)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing && <IndexerModal indexer={editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  );
}

/**
 * Prowlarr keeps the indexer definitions; this pulls them in and points the
 * searches at Prowlarr, so indexers that need their own login keep working.
 */
function ProwlarrCard({ onSynced }: { onSynced: () => void }) {
  const { data, reload } = useApi(() => api.prowlarr(), []);
  const [url, setUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');

  useEffect(() => { if (data?.url) setUrl((current) => current || data.url); }, [data?.url]);

  const save = async (sync: boolean) => {
    setBusy(true);
    try {
      await api.updateSettings({ prowlarrUrl: url, ...(apiKey ? { prowlarrApiKey: apiKey } : {}) });
      setApiKey('');
      if (sync) {
        const res = await api.syncProwlarr();
        setResult(`${res.found} in Prowlarr — ${res.created} added, ${res.updated} updated${res.disabled ? `, ${res.disabled} disabled` : ''}.`);
        onSynced();
      } else {
        setResult('Saved.');
      }
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="panel panel-flush">
      <div className="panel-head">
        <div>
          <h2>Prowlarr</h2>
          <p className="muted small">
            Manage indexers in Prowlarr and pull them in here. Searches are proxied through Prowlarr,
            so indexers that need a login, a cookie or a VPN keep working.
          </p>
        </div>
        {data?.configured && <span className="chip">{data.enabled}/{data.synced} enabled</span>}
      </div>
      <div className="form-grid">
        <label className="field"><span>Prowlarr URL</span>
          <input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.168.1.10:9696" />
        </label>
        <label className="field"><span>API key</span>
          <input className="input" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)}
            placeholder={data?.hasKey ? 'saved — leave blank to keep it' : 'Prowlarr → Settings → General'} />
        </label>
      </div>
      <div className="form-actions">
        <button className="btn" type="button" disabled={busy || !url} onClick={() => save(false)}>Save</button>
        <button className="btn btn-primary" type="button" disabled={busy || !url} onClick={() => save(true)}>
          {busy ? 'Syncing…' : 'Save & sync indexers'}
        </button>
        {result && <span className="muted small">{result}</span>}
      </div>
    </div>
  );
}

function IndexerModal({ indexer, onClose, onSaved }: { indexer: Indexer; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<Indexer>(indexer);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const clients = useApi(() => api.clients(), []);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const saved = form.id ? await api.updateIndexer(form.id, form) : await api.createIndexer(form);
      if (saved.id) await api.setEntityTags('indexer', saved.id, tagIds);
      toast('Indexer saved', 'success');
      onSaved();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  return (
    <Modal title={form.id ? 'Edit indexer' : 'Add indexer'} onClose={onClose}
      footer={<><button className="btn" onClick={onClose} type="button">Cancel</button>
        <button className="btn btn-primary" form="indexer-form" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button></>}>
      <form id="indexer-form" className="form-grid" onSubmit={save}>
        <label className="field"><span>Name</span>
          <input className="input" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="My indexer" />
        </label>
        <label className="field"><span>Type</span>
          <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            <option value="gutenberg">Project Gutenberg (built-in)</option>
            <option value="newznab">Newznab</option>
            <option value="torznab">Torznab</option>
            <option value="prowlarr">Prowlarr (synced)</option>
          </select>
        </label>
        {form.type === 'prowlarr' ? (
          <p className="muted small field-full">
            A Prowlarr indexer. Its address and key come from the Prowlarr panel above — change them there.
          </p>
        ) : (
          <label className="field field-full"><span>URL</span>
            <input className="input" value={form.url || ''} onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder={form.type === 'gutenberg' ? 'https://gutendex.com' : 'https://indexer.example.com'} />
          </label>
        )}
        {form.type !== 'gutenberg' && form.type !== 'prowlarr' && (
          <>
            <label className="field"><span>API key</span>
              <input className="input" type="password" value={form.api_key || ''} onChange={(e) => setForm({ ...form, api_key: e.target.value })} />
            </label>
            <label className="field"><span>Categories</span>
              <input className="input" value={form.categories || ''} onChange={(e) => setForm({ ...form, categories: e.target.value })} />
            </label>
          </>
        )}
        <label className="field"><span>Audiobook categories</span>
          <input className="input" value={form.categories_audiobook || ''} onChange={(e) => setForm({ ...form, categories_audiobook: e.target.value })} placeholder="3030,3000" />
        </label>
        <label className="field"><span>Minimum seeders</span>
          <input className="input" type="number" min={0} value={form.min_seeders ?? 0} onChange={(e) => setForm({ ...form, min_seeders: Number(e.target.value) })} />
        </label>
        <label className="field"><span>Maximum age (days)</span>
          <input className="input" type="number" min={0} value={form.max_age_days ?? 0} onChange={(e) => setForm({ ...form, max_age_days: Number(e.target.value) })} />
        </label>
        <label className="field"><span>Maximum size (MB)</span>
          <input className="input" type="number" min={0} value={form.max_size_mb ?? 0} onChange={(e) => setForm({ ...form, max_size_mb: Number(e.target.value) })} />
        </label>
        <label className="field"><span>Download client</span>
          <select className="input" value={form.client_id ?? ''}
            onChange={(e) => setForm({ ...form, client_id: e.target.value ? Number(e.target.value) : null })}>
            <option value="">Protocol default</option>
            {(clients.data || []).map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}
          </select>
          <small className="muted">Optional: send this indexer's releases to one client.</small>
        </label>
        <label className="field"><span>Priority</span>
          <input className="input" type="number" value={form.priority ?? 25} onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })} />
        </label>
        {form.type !== 'gutenberg' && (
          <label className="field checkline">
            <input type="checkbox" checked={form.rss_enabled !== 0 && form.rss_enabled !== false}
              onChange={(e) => setForm({ ...form, rss_enabled: e.target.checked })} />
            <span>Include in RSS sync</span>
          </label>
        )}
        <label className="field checkline"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          <span>Enabled</span></label>
        <TagPicker entity="indexer" id={form.id} value={tagIds} onChange={setTagIds} />
      </form>
    </Modal>
  );
}

const emptyClient: DownloadClient = { name: '', type: 'qbittorrent', host: '', port: 8080, username: '', password: '', category: 'shelfarr', url_base: '', enabled: true };

function ClientSettings() {
  const { data, error, loading, reload } = useApi(() => api.clients(), []);
  const [editing, setEditing] = useState<DownloadClient | null>(null);

  const remove = async (client: DownloadClient) => {
    if (!confirm(`Delete download client "${client.name}"?`)) return;
    try { await api.deleteClient(client.id!); toast('Client deleted', 'success'); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  const test = async (client: DownloadClient) => {
    toast(`Testing ${client.name}…`);
    try {
      const res = await api.testClient(client.id ? { id: client.id, type: client.type } : client);
      toast(res.message, res.ok ? 'success' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <>
      <div className="panel panel-flush">
        <div className="panel-head">
          <div>
            <h2>Download clients</h2>
            <p className="muted small">The built-in downloader fetches release URLs directly — no extra software needed.</p>
          </div>
          <button className="btn btn-primary" onClick={() => setEditing({ ...emptyClient })}>+ Add client</button>
        </div>

        {loading && <Loading />}
        {error && <div className="alert alert-error">{error}</div>}

        <table className="table">
          <thead><tr><th>Name</th><th>Type</th><th>Address</th><th>Category</th><th>Enabled</th><th /></tr></thead>
          <tbody>
            {(data || []).map((client) => (
              <tr key={client.id}>
                <td className="cell-strong">{client.name}</td>
                <td><span className="chip">{client.type}</span></td>
                <td className="muted">{client.type === 'builtin' ? 'local filesystem' : `${client.host}:${client.port}`}</td>
                <td className="muted">{client.category || '—'}</td>
                <td><span className={client.enabled ? 'dot dot-on' : 'dot'} /></td>
                <td className="cell-actions">
                  <button className="btn btn-sm btn-ghost" onClick={() => test(client)}>Test</button>
                  <button className="btn btn-sm" onClick={() => setEditing(client)}>Edit</button>
                  <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(client)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <PathMappings />

      {editing && <ClientModal client={editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  );
}

function ClientModal({ client, onClose, onSaved }: { client: DownloadClient; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<DownloadClient>(client);
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const isRemote = form.type !== 'builtin';
  // Picking a type fills in its usual port instead of leaving the previous one.
  const defaultPorts: Record<string, number> = {
    builtin: 0, qbittorrent: 8080, transmission: 9091, deluge: 8112, rtorrent: 8080,
    utorrent: 8080, downloadstation: 5000, hadouken: 7070, sabnzbd: 8080, nzbget: 6789,
  };
  const showsUsername = ['qbittorrent', 'nzbget', 'transmission', 'utorrent', 'downloadstation'].includes(form.type);
  const passwordLabel = form.type === 'sabnzbd' ? 'API key' : 'Password';

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const saved = form.id ? await api.updateClient(form.id, form) : await api.createClient(form);
      if (saved.id) await api.setEntityTags('client', saved.id, tagIds);
      toast('Download client saved', 'success');
      onSaved();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  return (
    <Modal title={form.id ? 'Edit download client' : 'Add download client'} onClose={onClose}
      footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" form="client-form" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button></>}>
      <form id="client-form" className="form-grid" onSubmit={save}>
        <label className="field"><span>Name</span>
          <input className="input" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="qBittorrent" />
        </label>
        <label className="field"><span>Type</span>
          <select className="input"
            value={form.type}
            onChange={(e) => setForm({ ...form, type: e.target.value, port: defaultPorts[e.target.value] ?? form.port })}>
            <option value="builtin">Built-in Downloader</option>
            <option value="qbittorrent">qBittorrent</option>
            <option value="transmission">Transmission</option>
            <option value="deluge">Deluge</option>
            <option value="rtorrent">rTorrent</option>
            <option value="utorrent">uTorrent</option>
            <option value="downloadstation">Synology Download Station</option>
            <option value="hadouken">Hadouken</option>
            <option value="sabnzbd">SABnzbd</option>
            <option value="nzbget">NZBGet</option>
          </select>
        </label>
        {isRemote && (
          <>
            <label className="field"><span>Host</span>
              <input className="input" value={form.host || ''} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder="192.168.1.10" />
            </label>
            <label className="field"><span>Port</span>
              <input className="input" type="number" value={form.port || 0} onChange={(e) => setForm({ ...form, port: Number(e.target.value) })} />
            </label>
            {showsUsername && (
              <label className="field"><span>Username</span>
                <input className="input" value={form.username || ''} onChange={(e) => setForm({ ...form, username: e.target.value })} />
              </label>
            )}
            <label className="field"><span>{passwordLabel}</span>
              <input className="input" type="password" value={form.password || ''} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </label>
            <label className="field"><span>URL base</span>
              <input className="input" value={form.url_base || ''} onChange={(e) => setForm({ ...form, url_base: e.target.value })} placeholder="optional" />
            </label>
          </>
        )}
        <label className="field"><span>Category</span>
          <input className="input" value={form.category || ''} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="shelfarr" />
        </label>
        <label className="field checkline"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          <span>Enabled</span></label>
        <TagPicker entity="client" id={form.id} value={tagIds} onChange={setTagIds} />
      </form>
    </Modal>
  );
}

/** Formats a profile allows, best first, and the point where upgrades stop. */
function QualityProfiles() {
  const { data, error, loading, reload } = useApi(() => api.qualityProfiles(), []);
  const [editing, setEditing] = useState<QualityProfile | null>(null);
  const [form, setForm] = useState({ name: '', formats: 'epub,mobi,azw3,pdf', cutoff: 'epub', upgradeAllowed: true });
  const [saving, setSaving] = useState(false);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.createProfile({
        name: form.name,
        formats: form.formats.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
        cutoff: form.cutoff.trim().toLowerCase(),
        upgradeAllowed: form.upgradeAllowed,
      });
      setForm({ name: '', formats: 'epub,mobi,azw3,pdf', cutoff: 'epub', upgradeAllowed: true });
      toast('Quality profile added', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const makeDefault = async (profile: QualityProfile) => {
    try { await api.updateProfile(profile.id, { isDefault: true }); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  const remove = async (profile: QualityProfile) => {
    if (!confirm(`Delete the profile "${profile.name}"? Books using it fall back to the default.`)) return;
    try { await api.deleteProfile(profile.id); toast('Profile deleted', 'success'); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <section className="panel panel-flush">
      <div className="panel-head">
        <div>
          <h2>Quality profiles</h2>
          <p className="muted small">
            Which formats are acceptable and when a book stops being upgraded. Assign one to an author
            or to a single book; anything without one follows the formats above.
          </p>
        </div>
      </div>
      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      <table className="table">
        <thead><tr><th>Name</th><th>Formats</th><th>Upgrade until</th><th>Upgrades</th><th /></tr></thead>
        <tbody>
          {(data || []).map((profile) => (
            <tr key={profile.id}>
              <td className="cell-strong">
                {profile.name}{profile.is_default && <span className="chip" style={{ marginLeft: 6 }}>default</span>}
              </td>
              <td className="muted">{profile.formats.join(' → ')}</td>
              <td className="muted">{profile.cutoff.toUpperCase()}</td>
              <td className="muted">{profile.upgrade_allowed ? 'allowed' : 'never'}</td>
              <td className="cell-actions">
                {!profile.is_default && <button className="btn btn-sm btn-ghost" onClick={() => makeDefault(profile)}>Make default</button>}
                <button className="btn btn-sm" onClick={() => setEditing(profile)}>Edit</button>
                <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(profile)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Name</span>
          <input className="input" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="EPUB or better" />
        </label>
        <label className="field"><span>Formats (best first)</span>
          <input className="input" value={form.formats} onChange={(e) => setForm({ ...form, formats: e.target.value })} />
        </label>
        <label className="field"><span>Upgrade until</span>
          <input className="input" value={form.cutoff} onChange={(e) => setForm({ ...form, cutoff: e.target.value })} />
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.upgradeAllowed} onChange={(e) => setForm({ ...form, upgradeAllowed: e.target.checked })} />
          <span>Allow upgrades</span>
        </label>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : '+ Add profile'}</button>
        </div>
      </form>
      {editing && <QualityProfileModal profile={editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </section>
  );
}

/** One shelf per media type: an audiobook library usually lives elsewhere. */
function RootFolders() {
  const { data, error, loading, reload } = useApi(() => api.rootFolders(), []);
  const [form, setForm] = useState({ path: '', mediaType: 'ebook', isDefault: true });
  const [saving, setSaving] = useState(false);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.createRootFolder({ path: form.path, mediaType: form.mediaType as 'ebook' | 'audiobook', isDefault: form.isDefault });
      setForm({ path: '', mediaType: 'ebook', isDefault: true });
      toast('Root folder added', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const remove = async (root: RootFolder) => {
    if (!confirm(`Remove the root folder ${root.path}? Nothing on disk is deleted.`)) return;
    try { await api.deleteRootFolder(root.id); toast('Root folder removed', 'success'); reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <section className="panel panel-flush">
      <div className="panel-head">
        <div>
          <h2>Root folders</h2>
          <p className="muted small">Where books are imported. Audiobooks usually live on their own share.</p>
        </div>
      </div>
      {loading && <Loading />}
      {error && <div className="alert alert-error">{error}</div>}
      <table className="table">
        <thead><tr><th>Path</th><th>Media type</th><th /></tr></thead>
        <tbody>
          {(data || []).map((root) => (
            <tr key={root.id}>
              <td className="cell-strong">{root.path}{root.is_default && <span className="chip" style={{ marginLeft: 6 }}>default</span>}</td>
              <td className="muted">{root.media_type}</td>
              <td className="cell-actions">
                <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(root)}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Path in this container</span>
          <input className="input" required value={form.path} onChange={(e) => setForm({ ...form, path: e.target.value })} placeholder="/audiobooks" />
        </label>
        <label className="field"><span>Media type</span>
          <select className="input" value={form.mediaType} onChange={(e) => setForm({ ...form, mediaType: e.target.value })}>
            <option value="ebook">Ebooks</option>
            <option value="audiobook">Audiobooks</option>
          </select>
        </label>
        <label className="field checkline">
          <input type="checkbox" checked={form.isDefault} onChange={(e) => setForm({ ...form, isDefault: e.target.checked })} />
          <span>Default for this media type</span>
        </label>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : '+ Add root folder'}</button>
        </div>
      </form>
    </section>
  );
}

/** Words a release must contain, must not contain, or is rewarded for. */
function ReleaseProfiles() {
  const { data, error, loading, reload } = useApi(() => api.releaseProfiles(), []);
  const [form, setForm] = useState({ name: '', required: '', excluded: '', preferred: '' });
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);

  const terms = (value: string) => value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const saved = await api.createReleaseProfile({
        name: form.name,
        required: terms(form.required),
        excluded: terms(form.excluded),
        preferred: terms(form.preferred),
      });
      if (saved.id) await api.setEntityTags('release_profile', saved.id, tagIds);
      setForm({ name: '', required: '', excluded: '', preferred: '' });
      toast('Release profile saved', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const toggle = async (profile: { id: number; enabled: boolean }) => {
    try {
      await api.updateReleaseProfile(profile.id, { enabled: !profile.enabled });
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const remove = async (profile: { id: number; name: string }) => {
    if (!confirm(`Delete release profile "${profile.name}"?`)) return;
    try {
      await api.deleteReleaseProfile(profile.id);
      toast('Release profile deleted', 'success');
      reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <section className="panel">
      <h2>Release profiles</h2>
      <p className="muted small">
        Rules every search has to pass. An excluded word rules a release out, a required word means
        at least one must appear, and preferred words add score — write <code>retail:25</code> to
        give a word a weight other than 10.
      </p>
      {error && <div className="alert alert-error">{error}</div>}
      {loading && <Loading />}
      {!loading && (data || []).length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr><th>Profile</th><th>Must contain</th><th>Must not contain</th><th>Preferred</th><th /></tr>
            </thead>
            <tbody>
              {(data || []).map((profile) => (
                <tr key={profile.id}>
                  <td className="cell-title">
                    {profile.name} {!profile.enabled && <span className="chip chip-muted">Off</span>}
                  </td>
                  <td className="muted small">{profile.required.join(', ') || '—'}</td>
                  <td className="muted small">{profile.excluded.join(', ') || '—'}</td>
                  <td className="muted small">{profile.preferred.join(', ') || '—'}</td>
                  <td className="cell-actions">
                    <button className="btn btn-xs" type="button" onClick={() => toggle(profile)}>
                      {profile.enabled ? 'Disable' : 'Enable'}
                    </button>
                    <button className="btn btn-xs btn-danger-ghost" type="button" onClick={() => remove(profile)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Name</span>
          <input className="input" required value={form.name} placeholder="No scans"
            onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label className="field"><span>Must contain (any of)</span>
          <input className="input" value={form.required} placeholder="epub, retail"
            onChange={(e) => setForm({ ...form, required: e.target.value })} />
        </label>
        <label className="field"><span>Must not contain</span>
          <input className="input" value={form.excluded} placeholder="scan, german"
            onChange={(e) => setForm({ ...form, excluded: e.target.value })} />
        </label>
        <label className="field"><span>Preferred (score)</span>
          <input className="input" value={form.preferred} placeholder="retail:25, illustrated"
            onChange={(e) => setForm({ ...form, preferred: e.target.value })} />
        </label>
        <TagPicker entity="release_profile" value={tagIds} onChange={setTagIds} />
        <div className="form-actions field-full">
          <button className="btn btn-primary" type="submit" disabled={saving}>
            {saving ? 'Saving…' : 'Add profile'}
          </button>
        </div>
      </form>
    </section>
  );
}

/** Gotify, ntfy, Discord, Telegram, Slack, Pushover and plain webhooks. */
function NotificationTargets() {
  const targets = useApi(() => api.notificationTargets(), []);
  const types = useApi(() => api.notificationTypes(), []);
  const [form, setForm] = useState({ name: '', type: 'gotify', url: '', token: '', events: '*', enabled: true });
  const [tagIds, setTagIds] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);

  const chosen = (types.data || []).find((entry: NotificationType) => entry.type === form.type);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      const saved = await api.createNotificationTarget(form);
      if (saved.id) await api.setEntityTags('notification', saved.id, tagIds);
      setForm({ name: '', type: 'gotify', url: '', token: '', events: '*', enabled: true });
      setTagIds([]);
      toast('Notification added', 'success');
      targets.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const test = async (target: NotificationTarget) => {
    try {
      const res = await api.testNotificationTarget(target.id);
      const row = res.results[0];
      toast(row?.ok ? `Sent to ${target.name}` : `${target.name}: ${row?.error || 'failed'}`, row?.ok ? 'success' : 'error');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const remove = async (target: NotificationTarget) => {
    if (!confirm(`Delete the notification "${target.name}"?`)) return;
    try { await api.deleteNotificationTarget(target.id); toast('Notification deleted', 'success'); targets.reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <section className="panel panel-flush">
      <div className="panel-head">
        <div>
          <h2>Chat notifications</h2>
          <p className="muted small">Send events to a chat service as well as the webhook and email above.</p>
        </div>
      </div>
      {targets.loading && <Loading />}
      {targets.error && <div className="alert alert-error">{targets.error}</div>}
      <table className="table">
        <thead><tr><th>Name</th><th>Type</th><th>Events</th><th>Enabled</th><th /></tr></thead>
        <tbody>
          {(targets.data || []).map((target) => (
            <tr key={target.id}>
              <td className="cell-strong">{target.name}</td>
              <td><span className="chip">{target.type}</span></td>
              <td className="muted">{target.events === '*' ? 'all events' : target.events}</td>
              <td><span className={target.enabled ? 'dot dot-on' : 'dot'} /></td>
              <td className="cell-actions">
                <button className="btn btn-sm btn-ghost" onClick={() => test(target)}>Test</button>
                <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(target)}>Delete</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Name</span>
          <input className="input" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Phone" />
        </label>
        <label className="field"><span>Type</span>
          <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            {(types.data || []).map((entry: NotificationType) => (
              <option key={entry.type} value={entry.type}>{entry.label}</option>
            ))}
          </select>
        </label>
        <label className="field"><span>{chosen?.fields.includes('url') ? 'URL / chat id' : 'URL'}</span>
          <input className="input" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
        </label>
        <label className="field"><span>{chosen?.fields.includes('token') ? 'Token / topic' : 'Token'}</span>
          <input className="input" type="password" value={form.token} onChange={(e) => setForm({ ...form, token: e.target.value })} />
        </label>
        <label className="field"><span>Events</span>
          <input className="input" value={form.events} onChange={(e) => setForm({ ...form, events: e.target.value })} placeholder="* or imported,downloadFailed" />
        </label>
        <p className="muted small field-full">{chosen?.hint}</p>
        <TagPicker entity="notification" value={tagIds} onChange={setTagIds} />
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : '+ Add notification'}</button>
        </div>
      </form>
    </section>
  );
}

/** Translates the paths a client reports into the paths this container sees. */
function PathMappings() {
  const mappings = useApi(() => api.pathMappings(), []);
  const clients = useApi(() => api.clients(), []);
  const [form, setForm] = useState({ clientId: '', remotePath: '', localPath: '' });
  const [saving, setSaving] = useState(false);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.createPathMapping({
        clientId: form.clientId ? Number(form.clientId) : null,
        remotePath: form.remotePath,
        localPath: form.localPath,
      });
      setForm({ clientId: '', remotePath: '', localPath: '' });
      toast('Path mapping added', 'success');
      mappings.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  const remove = async (mapping: PathMapping) => {
    try { await api.deletePathMapping(mapping.id); mappings.reload(); }
    catch (err) { toast((err as Error).message, 'error'); }
  };

  return (
    <section className="panel panel-flush">
      <div className="panel-head">
        <div>
          <h2>Remote path mapping</h2>
          <p className="muted small">
            A client in another container reports its own paths. Map them to the folders this container sees,
            or imports fail even though the file is there.
          </p>
        </div>
      </div>
      {mappings.loading && <Loading />}
      {mappings.error && <div className="alert alert-error">{mappings.error}</div>}
      <table className="table">
        <thead><tr><th>Client</th><th>Client path</th><th>This container</th><th /></tr></thead>
        <tbody>
          {(mappings.data || []).map((mapping) => {
            const owner = (clients.data || []).find((client) => client.id === mapping.client_id);
            return (
              <tr key={mapping.id}>
                <td className="cell-strong">{owner?.name || 'Every client'}</td>
                <td className="muted"><code>{mapping.remote_path}</code></td>
                <td className="muted"><code>{mapping.local_path}</code></td>
                <td className="cell-actions">
                  <button className="btn btn-sm btn-danger-ghost" onClick={() => remove(mapping)}>Remove</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Client</span>
          <select className="input" value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })}>
            <option value="">Every client</option>
            {(clients.data || []).map((client) => <option key={client.id} value={client.id}>{client.name}</option>)}
          </select>
        </label>
        <label className="field"><span>Path the client reports</span>
          <input className="input" value={form.remotePath} onChange={(e) => setForm({ ...form, remotePath: e.target.value })} placeholder="/downloads" />
        </label>
        <label className="field"><span>Path in this container</span>
          <input className="input" value={form.localPath} onChange={(e) => setForm({ ...form, localPath: e.target.value })} placeholder="/mnt/user/downloads" />
        </label>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : '+ Add mapping'}</button>
        </div>
      </form>
    </section>
  );
}


/**
 * Import lists: paste a Goodreads or StoryGraph export and add the shelf as
 * wanted books. Preview writes nothing; Import looks each row up on Open
 * Library and adds the ones that are new.
 */
function ImportLists() {
  const sources = useApi(() => api.importSources(), []);
  const [listForm, setListForm] = useState({ name: '', url: '', kind: 'csv' as 'csv' | 'rss', intervalHours: '24' });
  const [syncing, setSyncing] = useState(0);
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState<ImportListPreview | null>(null);
  const [result, setResult] = useState<ImportListResult | null>(null);
  const [monitor, setMonitor] = useState(true);
  const [busy, setBusy] = useState('');

  const loadFile = async (file?: File | null) => {
    if (!file) return;
    try {
      setCsv(await file.text());
      setPreview(null);
      setResult(null);
      toast(`Loaded ${file.name} — press Preview`, 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
  };

  const runPreview = async () => {
    if (!csv.trim()) { toast('Choose or paste a CSV export first', 'error'); return; }
    setBusy('preview');
    try {
      const data = await api.previewImportList(csv);
      setPreview(data);
      setResult(null);
      toast(`${data.summary.newBooks} new book(s) of ${data.summary.rows} rows`, 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const runImport = async () => {
    if (!preview) return;
    const fresh = preview.items.filter((item) => item.status === 'new');
    if (!fresh.length) { toast('Every book in this list is already in the library', 'info'); return; }
    setBusy('apply');
    try {
      const data = await api.applyImportList(fresh, monitor);
      setResult(data);
      setPreview(null);
      toast(`Added ${data.added} book(s)${data.failed ? `, ${data.failed} could not be matched` : ''}`,
        data.added ? 'success' : 'info');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const saveSource = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy('save');
    try {
      await api.createImportSource({
        name: listForm.name,
        url: listForm.url,
        kind: listForm.kind,
        intervalHours: Number(listForm.intervalHours) || 24,
        monitored: monitor,
      });
      setListForm({ name: '', url: '', kind: listForm.kind, intervalHours: listForm.intervalHours });
      sources.reload();
      toast('List saved. It will be fetched on its interval.', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setBusy(''); }
  };

  const syncSource = async (source: ImportSource) => {
    setSyncing(source.id);
    try {
      const data = await api.syncImportSource(source.id);
      toast(`Added ${data.added} from ${source.name}`, data.added ? 'success' : 'info');
      sources.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSyncing(0); }
  };

  const rows = (result?.items ?? preview?.items ?? []) as (ImportListPreviewItem & { error?: string })[];

  return (
    <section className="panel">
      <h2>Import lists</h2>
      <form className="form-grid" onSubmit={saveSource}>
        <label className="field"><span>Name</span>
          <input className="input" required value={listForm.name} onChange={(e) => setListForm({ ...listForm, name: e.target.value })} placeholder="Want to read" />
        </label>
        <label className="field"><span>URL</span>
          <input className="input" required type="url" value={listForm.url} onChange={(e) => setListForm({ ...listForm, url: e.target.value })} placeholder="https://example.com/shelf.csv" />
        </label>
        <label className="field"><span>Kind</span>
          <select className="input" value={listForm.kind} onChange={(e) => setListForm({ ...listForm, kind: e.target.value as 'csv' | 'rss' })}>
            <option value="csv">CSV export</option>
            <option value="rss">RSS or Atom feed</option>
          </select>
        </label>
        <label className="field"><span>Check every (hours)</span>
          <input className="input" type="number" min={1} max={168} value={listForm.intervalHours}
            onChange={(e) => setListForm({ ...listForm, intervalHours: e.target.value })} />
        </label>
        <div className="form-actions">
          <button className="btn btn-primary" type="submit" disabled={!!busy}>Save list</button>
        </div>
      </form>
      {(sources.data || []).length > 0 && (
        <table className="table">
          <tbody>
            {(sources.data || []).map((source) => (
              <tr key={source.id}>
                <td>{source.name}<div className="muted small">{source.kind} · {source.url}</div>
                  {source.last_error && <div className="muted small">{source.last_error}</div>}
                </td>
                <td className="row-actions">
                  <button className="btn btn-sm" type="button" disabled={syncing === source.id} onClick={() => syncSource(source)}>
                    {syncing === source.id ? 'Fetching…' : 'Fetch now'}
                  </button>
                  <button className="btn btn-sm" type="button" onClick={() => api.deleteImportSource(source.id).then(() => sources.reload())}>Remove</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">
        Paste a Goodreads or StoryGraph CSV export, or choose the file, to add a shelf as wanted books.
        Preview changes nothing; Import looks each row up on Open Library and adds the ones that are new.
      </p>
      <label className="field">
        <span>CSV file</span>
        <input className="input" type="file" accept=".csv,text/csv"
          onChange={(event) => loadFile(event.target.files?.[0])} />
      </label>
      <label className="field">
        <span>…or paste it</span>
        <textarea className="input" rows={5} value={csv}
          onChange={(event) => { setCsv(event.target.value); setPreview(null); setResult(null); }}
          placeholder={'Title,Author,ISBN,Exclusive Shelf\nPiranesi,Susanna Clarke,9781635575637,read'} />
      </label>
      <label className="field checkline">
        <input type="checkbox" checked={monitor} onChange={(event) => setMonitor(event.target.checked)} />
        <span>Monitor the imported books, so the automatic search looks for them</span>
      </label>
      <div className="form-actions">
        <button className="btn" type="button" onClick={runPreview} disabled={!!busy || !csv.trim()}>
          {busy === 'preview' ? 'Reading…' : 'Preview'}
        </button>
        <button className="btn btn-primary" type="button" onClick={runImport}
          disabled={!!busy || !preview || preview.summary.newBooks === 0}>
          {busy === 'apply' ? 'Importing…' : `Import ${preview ? preview.summary.newBooks : 0} book(s)`}
        </button>
        {preview && (
          <span className="muted small">
            {preview.summary.inLibrary} already in the library · source: {preview.source}
          </span>
        )}
        {result && (
          <span className="muted small">
            {result.added} added · {result.skipped} skipped · {result.failed} unmatched
          </span>
        )}
      </div>

      {rows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Title</th><th>Author</th><th>ISBN</th><th>Shelf</th><th>Status</th></tr></thead>
            <tbody>
              {rows.slice(0, 100).map((item) => (
                <tr key={`${item.line}-${item.title}`}>
                  <td className="cell-strong">{item.title}</td>
                  <td className="muted">{item.author || '—'}</td>
                  <td className="muted">{item.isbn || '—'}</td>
                  <td className="muted">{item.shelf || '—'}</td>
                  <td>
                    <span className="chip">{item.status}</span>
                    {item.matchedTitle && item.matchedTitle !== item.title && (
                      <span className="muted small"> {item.matchedTitle}</span>
                    )}
                    {item.error && <span className="muted small"> {item.error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > 100 && <p className="muted small">Showing the first 100 of {rows.length} rows.</p>}
        </div>
      )}
    </section>
  );
}

function TagsSettings() {
  const tags = useApi(() => api.tags(), []);
  const [name, setName] = useState('');
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      await api.createTag(name.trim());
      setName('');
      tags.reload();
      toast('Tag added', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  return (
    <section className="panel">
      <h2>Tags</h2>
      <p className="muted small">Assign tags to authors and books. An indexer, download client, notification or release profile that has tags applies only to books sharing one of them.</p>
      <form className="search-row" onSubmit={create}>
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="New tag" />
        <button className="btn btn-primary" type="submit">Add tag</button>
      </form>
      <div className="import-file-meta">
        {(tags.data || []).map((tag) => (
          <button key={tag.id} className="btn btn-sm" type="button" onClick={async () => { await api.deleteTag(tag.id); tags.reload(); }}>{tag.name} ×</button>
        ))}
      </div>
    </section>
  );
}

function MetadataProfiles() {
  const profiles = useApi(() => api.metadataProfiles(), []);
  const [editing, setEditing] = useState<MetadataProfile | null>(null);
  const [name, setName] = useState('English books');
  const [minPages, setMinPages] = useState('0');
  const [languages, setLanguages] = useState('en');
  const [skipIsbn, setSkipIsbn] = useState(false);
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      await api.createMetadataProfile({ name, minPages: Number(minPages) || 0, languages, skipMissingIsbn: skipIsbn, skipParts: true });
      profiles.reload();
      toast('Metadata profile added', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  return (
    <section className="panel">
      <h2>Metadata profiles</h2>
      <p className="muted small">Skip books that are too short, in the wrong language, missing an ISBN or release date, or only a part of a set.</p>
      <ul className="muted small">
        {(profiles.data || []).map((profile: MetadataProfile) => (
          <li key={profile.id}>{profile.name} · {profile.media_type} · {profile.languages || 'any language'} · {profile.min_pages || 0} pages
            <button className="btn btn-xs" type="button" onClick={() => setEditing(profile)}>Edit</button>
            <button className="btn btn-xs" type="button" onClick={async () => { await api.deleteMetadataProfile(profile.id); profiles.reload(); }}>Remove</button>
          </li>
        ))}
      </ul>
      {editing && <MetadataProfileModal profile={editing} onClose={() => setEditing(null)} onSaved={() => profiles.reload()} />}
      <form className="form-grid" onSubmit={create}>
        <label className="field"><span>Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field"><span>Minimum pages</span><input className="input" value={minPages} onChange={(e) => setMinPages(e.target.value)} /></label>
        <label className="field"><span>Languages</span><input className="input" value={languages} onChange={(e) => setLanguages(e.target.value)} placeholder="en, fr" /></label>
        <label className="field checkline"><input type="checkbox" checked={skipIsbn} onChange={(e) => setSkipIsbn(e.target.checked)} /><span>Skip books with no ISBN</span></label>
        <button className="btn btn-primary" type="submit">Add profile</button>
      </form>
    </section>
  );
}

function CalibreSettings() {
  const settings = useApi(() => api.settings(), []);
  const [url, setUrl] = useState('');
  const [library, setLibrary] = useState('');
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!settings.data) return;
    setUrl(settings.data.calibreUrl || '');
    setLibrary(settings.data.calibreLibrary || '');
    setEnabled(settings.data.calibreEnabled === 'true');
  }, [settings.data]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    try {
      await api.updateSettings({
        calibreEnabled: enabled ? 'true' : 'false',
        calibreUrl: url,
        calibreLibrary: library,
      });
      toast('Calibre settings saved', 'success');
      settings.reload();
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  const test = async () => {
    const result = await api.testCalibre();
    toast(result.message, result.ok ? 'success' : 'error');
  };
  return (
    <section className="panel">
      <h2>Calibre</h2>
      <p className="muted small">Optional. File metadata is written from Media Management whether or not Calibre is on. Turn this on only to also push a copy to a Calibre content server or a calibredb library.</p>
      <form className="form-grid" onSubmit={save}>
        <label className="field checkline"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /><span>Enable Calibre</span></label>
        <label className="field"><span>Content Server URL</span><input className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:8080" /></label>
        <label className="field"><span>calibredb library path</span><input className="input" value={library} onChange={(e) => setLibrary(e.target.value)} placeholder="/entertainment/calibre" /></label>
        <div className="form-actions">
          <button className="btn" type="button" onClick={test}>Test connection</button>
          <button className="btn btn-primary" type="submit">Save</button>
        </div>
      </form>
    </section>
  );
}
