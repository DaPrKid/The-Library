import { useEffect, useState } from 'react';
import { NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { api } from './lib/api';
import { ToastHost, useApi } from './components/ui';
import Library from './pages/Library';
import AuthorPage from './pages/AuthorPage';
import BookPage from './pages/BookPage';
import Wanted from './pages/Wanted';
import Calendar from './pages/Calendar';
import Activity from './pages/Activity';
import SettingsPage from './pages/SettingsPage';

const nav = [
  { to: '/', label: 'Library', end: true, icon: '▤' },
  { to: '/wanted', label: 'Wanted', end: false, icon: '◬' },
  { to: '/calendar', label: 'Calendar', end: false, icon: '▦' },
  { to: '/activity', label: 'Activity', end: false, icon: '◔' },
  { to: '/settings', label: 'Settings', end: false, icon: '⚙' },
];

function HeaderSearch() {
  const [value, setValue] = useState('');
  const navigate = useNavigate();
  return (
    <form className="topbar" onSubmit={(event) => {
      event.preventDefault();
      navigate(`/?q=${encodeURIComponent(value.trim())}`);
    }}>
      <label className="search-bubble">
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        <input aria-label="Search books and authors" placeholder="Search books and authors" value={value} onChange={(event) => setValue(event.target.value)} />
      </label>
    </form>
  );
}

export default function App() {
  const health = useApi(() => api.health(), []);
  const me = useApi(() => api.me(), []);
  useEffect(() => {
    const refresh = () => health.reload();
    window.addEventListener('shelfarr:library-changed', refresh);
    return () => window.removeEventListener('shelfarr:library-changed', refresh);
  }, [health.reload]);
  const counts = health.data?.counts;
  const username = me.data?.user.username;
  const role = me.data?.user.role;
  // Settings change what the whole container does, so a viewer does not see the
  // tab at all — the API refuses those writes anyway.
  const items = nav.filter((item) => item.to !== '/settings' || role === 'admin');

  return (
    <div className="shell">
      <aside className="sidebar" aria-label="Primary">
        <div className="brand">
          <div className="brand-mark">S</div>
          <div>
            <div className="brand-name">Shelfarr</div>
            <div className="brand-sub">Book manager</div>
          </div>
        </div>

        <nav className="nav">
          {items.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end}
              className={({ isActive }) => (isActive ? 'nav-link active' : 'nav-link')}>
              <span className="nav-icon">{item.icon}</span>
              <span>{item.label}</span>
              {item.label === 'Activity' && counts?.queued ? <span className="nav-badge">{counts.queued}</span> : null}
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div className="stat"><span className="stat-value">{counts?.authors ?? '—'}</span><span className="stat-label">authors</span></div>
          <div className="stat"><span className="stat-value">{counts?.books ?? '—'}</span><span className="stat-label">on shelf</span></div>
          <div className="stat"><span className="stat-value">{counts?.files ?? '—'}</span><span className="stat-label">files</span></div>
          <div className="account">
            <span className="account-name" title={username ?? ''}>{username ?? 'Signed in'}</span>
            <form method="post" action="/logout">
              <button type="submit" className="signout">Sign out</button>
            </form>
          </div>
          <div className="version">Shelfarr · v{health.data?.version ?? '—'}</div>
        </div>
      </aside>

      <main className="main">
        <HeaderSearch />
        <Routes>
          <Route path="/" element={<Library />} />
          <Route path="/author/:id" element={<AuthorPage />} />
          <Route path="/book/:id" element={<BookPage />} />
          <Route path="/wanted" element={<Wanted />} />
          <Route path="/calendar" element={<Calendar />} />
          <Route path="/activity" element={<Activity />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<div className="page"><h1>Not found</h1><p className="muted">That page does not exist.</p></div>} />
        </Routes>
      </main>
      <ToastHost />
    </div>
  );
}
