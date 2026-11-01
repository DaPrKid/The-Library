import { useEffect, useState } from 'react';
import { api, relativeTime } from '../lib/api';
import type { DownloadClient, Indexer, Settings } from '../lib/api';
import { Loading, Modal, toast, useApi } from '../components/ui';
import { MaintenanceSettings, NotificationSettings, UserSettings } from './SettingsSections';

export default function SettingsPage() {
  const [tab, setTab] = useState<'general' | 'maintenance' | 'notifications' | 'indexers' | 'clients' | 'users'>('general');
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>Settings</h1>
          <p className="muted small">Library paths, indexers and download clients.</p>
        </div>
      </header>

      <div className="tabs">
        <button className={tab === 'general' ? 'tab active' : 'tab'} onClick={() => setTab('general')}>General</button>
        <button className={tab === 'maintenance' ? 'tab active' : 'tab'} onClick={() => setTab('maintenance')}>Maintenance</button>
        <button className={tab === 'notifications' ? 'tab active' : 'tab'} onClick={() => setTab('notifications')}>Notifications</button>
        <button className={tab === 'indexers' ? 'tab active' : 'tab'} onClick={() => setTab('indexers')}>Indexers</button>
        <button className={tab === 'clients' ? 'tab active' : 'tab'} onClick={() => setTab('clients')}>Download clients</button>
        <button className={tab === 'users' ? 'tab active' : 'tab'} onClick={() => setTab('users')}>Accounts</button>
      </div>

      {tab === 'general' && <GeneralSettings />}
      {tab === 'maintenance' && <MaintenanceSettings />}
      {tab === 'notifications' && <NotificationSettings />}
      {tab === 'indexers' && <IndexerSettings />}
      {tab === 'clients' && <ClientSettings />}
      {tab === 'users' && <UserSettings />}
    </div>
  );
}

function GeneralSettings() {
  const { data, error, loading } = useApi(() => api.settings(), []);
  const [form, setForm] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const automation = useApi(() => api.automation(), []);
  const [running, setRunning] = useState(false);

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
      <section className="panel">
        <h2>Library</h2>
        <label className="field">
          <span>Root folder</span>
          <input className="input" value={form.rootFolder} onChange={set('rootFolder')} />
          <small className="muted">Where imported books are stored. Inside Docker this is usually <code>/books</code>.</small>
        </label>
        <label className="field">
          <span>Downloads folder</span>
          <input className="input" value={form.downloadsFolder} onChange={set('downloadsFolder')} />
          <small className="muted">Scratch space for in-progress downloads (usually <code>/downloads</code>).</small>
        </label>
        <label className="field">
          <span>File naming template</span>
          <input className="input" value={form.namingTemplate} onChange={set('namingTemplate')} />
          <small className="muted">Tokens: <code>{'{Author}'}</code> <code>{'{Title}'}</code> <code>{'{Year}'}</code> <code>{'{Format}'}</code>. Use <code>/</code> for subfolders.</small>
        </label>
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

      <div className="form-actions">
        <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
        {form.dataFolder && <span className="muted small">Database: {form.dataFolder}/shelfarr.db</span>}
      </div>
    </form>
  );
}

const emptyIndexer: Indexer = { name: '', type: 'newznab', url: '', api_key: '', categories: '7000,7020', enabled: true, priority: 25 };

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
                <td className="cell-strong">{indexer.name}</td>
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
  const [saving, setSaving] = useState(false);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (form.id) await api.updateIndexer(form.id, form);
      else await api.createIndexer(form);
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
        <label className="field"><span>Priority</span>
          <input className="input" type="number" value={form.priority ?? 25} onChange={(e) => setForm({ ...form, priority: Number(e.target.value) })} />
        </label>
        <label className="field checkline"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          <span>Enabled</span></label>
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

      {editing && <ClientModal client={editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </>
  );
}

function ClientModal({ client, onClose, onSaved }: { client: DownloadClient; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState<DownloadClient>(client);
  const [saving, setSaving] = useState(false);
  const isRemote = form.type !== 'builtin';
  // Picking a type fills in its usual port instead of leaving the previous one.
  const defaultPorts: Record<string, number> = { builtin: 0, qbittorrent: 8080, transmission: 9091, deluge: 8112, sabnzbd: 8080, nzbget: 6789 };
  const showsUsername = form.type === 'qbittorrent' || form.type === 'nzbget' || form.type === 'transmission';
  const passwordLabel = form.type === 'sabnzbd' ? 'API key' : 'Password';

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      if (form.id) await api.updateClient(form.id, form);
      else await api.createClient(form);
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
      </form>
    </Modal>
  );
}

