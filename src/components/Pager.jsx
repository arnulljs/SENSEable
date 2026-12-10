// Pager.jsx — page navigation for server-paged tables (readings, actuations).
// `total` rows, `offset` of the first row shown, `size` rows per page.
// `reachable` caps how far back the server can page (null = all of it).
const PAGE_SIZES = [25, 50, 100];

export default function Pager({ total, offset, size, onOffset, onSize, reachable = null, busy = false }) {
  const last = Math.max(0, Math.min(total, reachable ?? total) - 1);
  const page = Math.floor(offset / size) + 1;
  const pages = Math.floor(last / size) + 1;
  const go = (p) => onOffset(Math.min(Math.max(p, 1), pages) * size - size);
  return (
    <div className="pager">
      <span className="pager-info">
        {total ? `${(offset + 1).toLocaleString()}–${Math.min(offset + size, total).toLocaleString()} of ${total.toLocaleString()}` : 'No rows'}
        {reachable != null && total > reachable && ` (newest ${reachable.toLocaleString()} browsable)`}
      </span>
      <label className="pager-size">
        Rows
        <select className="export-btn" value={size} onChange={(e) => onSize(Number(e.target.value))}>
          {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <button className="export-btn" disabled={busy || page <= 1} onClick={() => go(1)} aria-label="First page">«</button>
      <button className="export-btn" disabled={busy || page <= 1} onClick={() => go(page - 1)} aria-label="Previous page">‹ Prev</button>
      <span className="pager-page">
        Page
        <input
          type="number" min={1} max={pages} value={page} aria-label="Page number"
          onChange={(e) => { const p = Number(e.target.value); if (Number.isInteger(p)) go(p); }}
        />
        of {pages.toLocaleString()}
      </span>
      <button className="export-btn" disabled={busy || page >= pages} onClick={() => go(page + 1)} aria-label="Next page">Next ›</button>
      <button className="export-btn" disabled={busy || page >= pages} onClick={() => go(pages)} aria-label="Last page">»</button>
    </div>
  );
}
