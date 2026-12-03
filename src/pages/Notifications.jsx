// Notifications.jsx — System notifications: filter, sort, mark read, delete.
import { useEffect, useMemo, useState } from 'react';

// Stable identity for the empty case.
const EMPTY = [];

const ICONS = {
  warning: '⚠️',
  info:    'ℹ️',
  success: '✅',
  fault:   '🔴',
};

const TYPES = [
  ['all', 'All types'], ['fault', 'Faults'], ['warning', 'Warnings'],
  ['success', 'Resolved'], ['info', 'Info'],
];
const PERIODS = [
  ['all', 'All time', Infinity], ['24h', 'Last 24 hours', 864e5],
  ['7d', 'Last 7 days', 7 * 864e5], ['30d', 'Last 30 days', 30 * 864e5],
];
const SORTS = [
  ['new', 'Newest first'], ['old', 'Oldest first'], ['unread', 'Unread first'], ['type', 'Most severe first'],
];
const SEVERITY = { fault: 0, warning: 1, info: 2, success: 3 };
const PAGE = 100;                 // rows rendered before "Show more"

// Node a notification is about, from its text (they all name the node, e.g.
// "ESP32 NODE-7E57F8 went offline"); null for platform-wide ones.
const nodeOf = (n) => `${n.title} ${n.message}`.match(/\bNODE-[0-9A-F]{6}\b/i)?.[0].toUpperCase() ?? null;

// `notifications` arrives pre-filtered to the signed-in org by App.jsx and is
// fetched from the backend, which raises a notification when a port crosses its
// configured safe range.
//
// The list is rendered straight from props rather than copied into state. It
// used to be `useState(notificationsProp ?? allNotifications)`, and a useState
// initializer runs ONCE — so the component kept its first-render snapshot
// forever. New alerts arriving from the backend never appeared, and the page
// silently showed a stale list while the database had unread threshold
// breaches on it. Read state is owned by App.jsx, which persists it. Filters,
// sort and the selection are view state only, kept here.
export default function Notifications({
  notifications: notificationsProp,
  onMarkRead,
  onMarkAllRead,
  onUpdate,
  readOnly = false,
}) {
  const notifs = notificationsProp ?? EMPTY;
  const [q, setQ] = useState('');
  const [type, setType] = useState('all');
  const [status, setStatus] = useState('all');
  const [node, setNode] = useState('all');
  const [period, setPeriod] = useState('all');
  const [sort, setSort] = useState('new');
  const [picked, setPicked] = useState(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  // "Last 24 hours" is measured from a clock that ticks once a minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const nodes = useMemo(() => [...new Set(notifs.map(nodeOf).filter(Boolean))].sort(), [notifs]);

  const shown = useMemo(() => {
    const span = PERIODS.find(([k]) => k === period)[2];
    const since = Number.isFinite(span) ? now - span : -Infinity;
    const needle = q.trim().toLowerCase();
    const list = notifs.filter((n) =>
      (type === 'all' || n.type === type)
      && (status === 'all' || (status === 'unread' ? !n.read : n.read))
      && (node === 'all' || nodeOf(n) === node)
      && (n.createdAt == null || n.createdAt >= since)
      && (!needle || `${n.title} ${n.message}`.toLowerCase().includes(needle)));
    const t = (n) => n.createdAt ?? 0;
    const by = {
      new: (a, b) => t(b) - t(a),
      old: (a, b) => t(a) - t(b),
      unread: (a, b) => Number(a.read) - Number(b.read) || t(b) - t(a),
      type: (a, b) => (SEVERITY[a.type] ?? 9) - (SEVERITY[b.type] ?? 9) || t(b) - t(a),
    }[sort];
    return list.sort(by);
  }, [notifs, q, type, status, node, period, sort, now]);

  // Only rows still on screen can be selected; anything filtered away or
  // deleted elsewhere drops out of the selection by itself.
  const shownIds = new Set(shown.map((n) => n.id));
  const selected = [...picked].filter((id) => shownIds.has(id));
  const allPicked = shown.length > 0 && selected.length === shown.length;

  const unread = notifs.filter(n => !n.read).length;
  const filtered = q || type !== 'all' || status !== 'all' || node !== 'all' || period !== 'all';

  function toggle(id) {
    setConfirming(false);
    setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  function toggleAll() {
    setConfirming(false);
    setPicked(allPicked ? new Set() : new Set(shown.map((n) => n.id)));
  }
  function act(ids, action) {
    if (readOnly || !ids.length) return;
    onUpdate?.(ids, action);
    setPicked(new Set());
    setConfirming(false);
  }
  function clearFilters() {
    setQ(''); setType('all'); setStatus('all'); setNode('all'); setPeriod('all');
  }

  const sel = (value, set, options, label) => (
    <select className="input-field notif-select" value={value} aria-label={label}
            onChange={(e) => { set(e.target.value); setLimit(PAGE); }}>
      {options.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
    </select>
  );

  return (
    <div>
      <div className="page-header" style={{ paddingBottom: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h1 className="page-title" style={{ marginBottom: 0 }}>
            Notifications
            {unread > 0 && (
              <span style={{
                marginLeft: 10, fontSize: 12, background: 'var(--orange)', color: '#fff',
                padding: '2px 8px', borderRadius: 12, fontWeight: 600,
              }}>
                {unread} new
              </span>
            )}
          </h1>
          {unread > 0 && !readOnly && (
            <button className="btn-ghost" onClick={() => onMarkAllRead?.()}>
              Mark all as read
            </button>
          )}
        </div>
      </div>

      <div className="page-body">
        {notifs.length > 0 && (
          <div className="notif-toolbar">
            <input
              type="search" className="input-field notif-search" placeholder="Search notifications"
              aria-label="Search notifications" value={q}
              onChange={(e) => { setQ(e.target.value); setLimit(PAGE); }}
            />
            {sel(type, setType, TYPES, 'Type')}
            {sel(status, setStatus, [['all', 'Read and unread'], ['unread', 'Unread'], ['read', 'Read']], 'Read status')}
            {nodes.length > 0 && sel(node, setNode, [['all', 'All nodes'], ...nodes.map((n) => [n, n])], 'Node')}
            {sel(period, setPeriod, PERIODS, 'Time period')}
            {sel(sort, setSort, SORTS, 'Sort')}
          </div>
        )}

        {notifs.length > 0 && (
          <div className="notif-actions">
            {!readOnly && (
              <label className="notif-check-all">
                <input type="checkbox" checked={allPicked} disabled={!shown.length} onChange={toggleAll} />
                {selected.length ? `${selected.length} selected` : 'Select all'}
              </label>
            )}
            {!readOnly && selected.length > 0 && !confirming && (
              <>
                <button className="btn-ghost" onClick={() => act(selected, 'read')}>Mark read</button>
                <button className="btn-ghost notif-danger" onClick={() => setConfirming(true)}>Delete</button>
              </>
            )}
            {!readOnly && confirming && (
              <span className="notif-confirm">
                Delete {selected.length} notification{selected.length === 1 ? '' : 's'}? This can&rsquo;t be undone.
                <button className="btn-ghost notif-danger" onClick={() => act(selected, 'delete')}>Delete</button>
                <button className="btn-ghost" onClick={() => setConfirming(false)}>Cancel</button>
              </span>
            )}
            <span className="notif-count">
              {filtered ? `${shown.length} of ${notifs.length}` : `${notifs.length}`} notification{notifs.length === 1 ? '' : 's'}
              {filtered && <button className="btn-link" onClick={clearFilters}>Clear filters</button>}
            </span>
          </div>
        )}

        {notifs.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-3)' }}>
            No notifications yet.
          </div>
        ) : shown.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-3)' }}>
            No notifications match these filters.
          </div>
        ) : (
          <div className="notif-list">
            {shown.slice(0, limit).map(notif => (
              <div
                key={notif.id}
                className={`notif-item${!notif.read ? ' unread' : ''}`}
                onClick={() => { if (!readOnly && !notif.read) onMarkRead?.(notif.id); }}
              >
                {!readOnly && (
                  <input
                    type="checkbox" className="notif-check" aria-label={`Select: ${notif.title}`}
                    checked={picked.has(notif.id)}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggle(notif.id)}
                  />
                )}
                <div className={`notif-icon ${notif.type}`}>
                  {ICONS[notif.type] ?? '•'}
                </div>
                <div className="notif-body">
                  <div className="notif-title">{notif.title}</div>
                  <div className="notif-msg">{notif.message}</div>
                  <div className="notif-time">{notif.time}</div>
                </div>
                {!notif.read && <div className="notif-unread-dot" />}
                {!readOnly && (
                  <button
                    className="notif-delete" title="Delete" aria-label={`Delete: ${notif.title}`}
                    onClick={(e) => { e.stopPropagation(); act([notif.id], 'delete'); }}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
            {shown.length > limit && (
              <button className="btn-ghost notif-more" onClick={() => setLimit((l) => l + PAGE)}>
                Show {Math.min(PAGE, shown.length - limit)} more ({shown.length - limit} left)
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
