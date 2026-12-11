import { useEffect } from 'react';
import { NavLink, Route, Routes, useLocation } from 'react-router-dom';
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

export default function App() {
  const health = useApi(() => api.health(), []);
  const me = useApi(() => api.me(), []);
  const location = useLocation();
  // The counts and the queue badge come from health, so it is read again on
  // every page change and while a page stays open; fetched once it went stale.
  useEffect(() => { health.reload(); }, [location.pathname, health.reload]);
  useEffect(() => {
    const timer = setInterval(() => health.reload(), 30_000);
    return () => clearInterval(timer);
  }, [health.reload]);
  const counts = health.data?.counts;
  const username = me.data?.user.username;
  const role = me.data?.user.role;
  // Settings change what the whole container does, so a viewer does not see the
  // tab at all — the API refuses those writes anyway.
  const items = nav.filter((item) => item.to !== '/settings' || role === 'admin');

  return (
    <div className="shell">
      <aside className="sidebar">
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
          <div className="stat"><span className="stat-value">{counts?.owned ?? '—'}</span><span className="stat-label">books</span></div>
          <div className="stat"><span className="stat-value">{counts?.audiobooks ?? '—'}</span><span className="stat-label">audiobooks</span></div>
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
