import { useEffect, useState } from 'react';
import { api, formatBytes, relativeTime, systemBackupUrl } from '../lib/api';
import type { BackfillState, ScanResult, Settings, SystemStatus, UserAccount } from '../lib/api';
import { Loading, toast, useApi } from '../components/ui';

export function MaintenanceSettings() {
  const settings = useApi(() => api.settings(), []);
  const status = useApi(() => api.systemStatus(), []);
  const [checks, setChecks] = useState<Record<string, { exists: boolean; writable: boolean }>>({});
  const [busy, setBusy] = useState('');
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [createMissing, setCreateMissing] = useState(true);
  const [backfill, setBackfill] = useState<BackfillState | null>(null);
  const [token, setToken] = useState('');

  useEffect(() => { if (settings.data) setToken(settings.data.opdsToken || ''); }, [settings.data]);

  // Poll only while a backfill is actually running.
  useEffect(() => {
    if (!backfill?.running) return;
    const timer = setInterval(() => {
      api.backfillState()
        .then((next) => { setBackfill(next); if (!next.running) status.reload(); })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [backfill?.running, status.reload]);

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

  const runBackfill = async () => {
    setBusy('backfill');
    try {
      setBackfill(await api.backfill());
      toast('Rewriting metadata for every EPUB — progress is below', 'success');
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

  const opdsUrl = `${window.location.origin}/opds`;
  const progress = backfill ?? info?.backfill ?? null;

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
          never seen. Rename applies the naming template to every file on the shelf.
        </p>
        <label className="field checkline">
          <input type="checkbox" checked={createMissing} onChange={(e) => setCreateMissing(e.target.checked)} />
          <span>Create books for files the library does not know</span>
        </label>
        <div className="form-actions">
          <button className="btn" type="button" onClick={runScan} disabled={busy === 'scan'}>
            {busy === 'scan' ? 'Scanning…' : 'Scan library'}
          </button>
          <button className="btn" type="button" onClick={runOrganise} disabled={busy === 'organise'}>
            {busy === 'organise' ? 'Renaming…' : 'Rename all files'}
          </button>
          <button className="btn" type="button" onClick={runBackfill} disabled={busy === 'backfill' || progress?.running}>
            {progress?.running ? 'Rewriting metadata…' : 'Rewrite metadata in all EPUBs'}
          </button>
        </div>
        {scan && (
          <p className="small">
            Scanned {scan.scanned} file{scan.scanned === 1 ? '' : 's'}: {scan.adopted} adopted, {scan.created} new,{' '}
            {scan.skipped} already known, {scan.unmatched.length} unmatched.
          </p>
        )}
        {progress && (progress.running || progress.total > 0) && (
          <p className="small muted">
            Metadata: {progress.done}/{progress.total} done · {progress.embedded} written · {progress.failed} failed
            {progress.lastError ? ` · ${progress.lastError}` : ''}
          </p>
        )}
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

      <section className="panel">
        <h2>Backup</h2>
        <p className="muted small">
          Downloads a consistent copy of the SQLite database. Settings, indexers and history are all in there.
        </p>
        <a className="btn" href={systemBackupUrl}>Download database backup</a>
      </section>
    </div>
  );
}

export function NotificationSettings() {
  const { data, error, loading } = useApi(() => api.settings(), []);
  const [form, setForm] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => { if (data) setForm(data); }, [data]);
  if (loading || !form) return error ? <div className="alert alert-error">{error}</div> : <Loading />;

  const set = (key: keyof Settings) => (event: React.ChangeEvent<HTMLInputElement>) =>
    setForm({ ...form, [key]: event.target.value });

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    try {
      await api.updateSettings(form);
      toast('Notification settings saved', 'success');
    } catch (err) { toast((err as Error).message, 'error'); }
    finally { setSaving(false); }
  };

  return (
    <form className="settings-form" onSubmit={save}>
      <section className="panel">
        <h2>Webhook</h2>
        <label className="field">
          <span>Webhook URL</span>
          <input className="input" value={form.notifyWebhook} onChange={set('notifyWebhook')}
            placeholder="https://ntfy.sh/my-shelfarr" />
          <small className="muted">
            Receives a JSON POST on grabs, imports and failures. Anything that accepts a webhook works — ntfy,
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
      </div>
    </form>
  );
}

export function UserSettings() {
  const { data, error, loading, reload } = useApi(() => api.users(), []);
  const [form, setForm] = useState({ email: '', username: '', password: '', role: 'user' });
  const [busy, setBusy] = useState(false);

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
        <table className="table">
          <thead><tr><th>Username</th><th>Email</th><th>Role</th><th /></tr></thead>
          <tbody>
            {(data || []).map((user) => (
              <tr key={user.id}>
                <td className="cell-strong">{user.username}</td>
                <td className="muted">{user.email}</td>
                <td><span className="chip">{user.role}</span></td>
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
