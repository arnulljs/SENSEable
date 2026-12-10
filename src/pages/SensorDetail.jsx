// SensorDetail.jsx — Per-port detail view (gauge + trend + history + Edit Sensor)
import { useEffect, useState } from 'react';
import GaugeCard from '../components/GaugeCard';
import { statusLabel, windowLine, fmt } from '../lib/windowStats';
import { fetchReadings, fetchReadingsPage, fetchSensorProfiles, createSensorProfile, deleteSensorProfile } from '../api';
import Pager from '../components/Pager';

// "Export data" ranges. `null` = the rows on screen (no server call).
const EXPORT_RANGES = [
  ['shown', 'This page', null],
  ['30m', 'Last 30 minutes', 30 * 60e3],
  ['1h', 'Last hour', 3600e3],
  ['6h', 'Last 6 hours', 6 * 3600e3],
  ['24h', 'Last 24 hours', 24 * 3600e3],
  ['7d', 'Last 7 days', 7 * 24 * 3600e3],
  ['30d', 'Last 30 days', 30 * 24 * 3600e3],
];

// Saved sensor profiles live in the database (/api/sensor-profiles), per
// organization, so they survive sign-out and are shared by its members. Only
// the organization's own profiles are listed; there are no built-in ones.

// ── Tiny SVG line chart ──────────────────────────────────────────────────────
function TrendChart({ history, rangeMin, rangeMax }) {
  const W = 320, H = 80, PAD_X = 10, PAD_Y = 8;
  const innerW = W - PAD_X * 2;
  const innerH = H - PAD_Y * 2;
  const span = rangeMax - rangeMin || 1;
  // Only samples with a number can be drawn. A new or switched-off channel has
  // none, and the area fill below needs a first and last point — without this
  // guard the page threw on pts[0] and the whole app went blank.
  const drawable = (history ?? []).filter((h) => Number.isFinite(Number(h.value)));
  if (!drawable.length) {
    return (
      <div className="trend-chart" style={{
        height: H, display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 12, color: 'var(--text-3)',
      }}>
        No readings yet
      </div>
    );
  }
  const n = drawable.length;

  const yOf = (v) => PAD_Y + innerH - ((v - rangeMin) / span) * innerH;
  const pts = drawable.map((h, i) => ({
    x: PAD_X + (i / Math.max(n - 1, 1)) * innerW,
    y: yOf(h.value),
    // The window's extremes, drawn as a whisker behind the mean.
    lo: Number.isFinite(h.min) ? yOf(h.min) : null,
    hi: Number.isFinite(h.max) ? yOf(h.max) : null,
    tip: [h.timestamp, `${h.value}`, windowLine(h)?.text].filter(Boolean).join(' · '),
  }));

  const polyline = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  // Fill area under the line
  const areaPoints = [
    `${pts[0].x},${H - PAD_Y}`,
    ...pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`),
    `${pts[pts.length - 1].x},${H - PAD_Y}`,
  ].join(' ');

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="trend-chart">
      {/* Horizontal grid lines */}
      {[0, 0.5, 1].map(t => (
        <line key={t}
          x1={PAD_X} y1={PAD_Y + innerH * (1 - t)}
          x2={W - PAD_X} y2={PAD_Y + innerH * (1 - t)}
          stroke="#E5E7EB" strokeWidth={1}
        />
      ))}

      {/* Fill area */}
      <polygon points={areaPoints} fill="#2563EB" opacity={0.07} />

      {/* Min–max of each window */}
      {pts.map((p, i) => p.lo != null && p.hi != null && (
        <line key={`w${i}`} x1={p.x} x2={p.x} y1={p.lo} y2={p.hi}
          stroke="#2563EB" strokeOpacity={0.35} strokeWidth={3} strokeLinecap="round" />
      ))}

      {/* Line */}
      <polyline points={polyline} fill="none" stroke="#2563EB" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />

      {/* Data points */}
      {pts.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r={i === n - 1 ? 4 : 2.5}
          fill={i === n - 1 ? '#2563EB' : '#93C5FD'}
          stroke={i === n - 1 ? 'white' : 'none'}
          strokeWidth={i === n - 1 ? 1.5 : 0}
        ><title>{p.tip}</title></circle>
      ))}
    </svg>
  );
}

// ── Edit Sensor Modal ────────────────────────────────────────────────────────
// Lets the user revise a port's configuration metadata (label/unit/range/
// safe range) — the same fields the thesis's port-configuration workflow
// describes as "sensor metadata and settings" — and optionally bank the
// current values as a reusable named profile, or apply a previously saved
// one. Telemetry fields (value/status/history) are never edited here; those
// stay live.
function EditSensorModal({ port, profiles, onSaveProfile, onDeleteProfile, onSave, onClose }) {
  const [form, setForm] = useState({
    label: port.label,
    unit: port.unit,
    rangeMin: String(port.rangeMin),
    rangeMax: String(port.rangeMax),
    safeMin: String(port.safeMin),
    safeMax: String(port.safeMax),
  });
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [newProfileName, setNewProfileName] = useState('');
  const [error, setError] = useState('');
  const [profileMsg, setProfileMsg] = useState('');
  const [saving, setSaving] = useState(false);

  function setField(key, value) {
    setForm(prev => ({ ...prev, [key]: value }));
    setError('');
  }

  function handleApplyProfile(id) {
    setSelectedProfileId(id);
    if (!id) return;
    const profile = profiles.find(p => p.id === id);
    if (!profile) return;
    setForm({
      label: profile.label,
      unit: profile.unit,
      rangeMin: String(profile.rangeMin),
      rangeMax: String(profile.rangeMax),
      safeMin: String(profile.safeMin),
      safeMax: String(profile.safeMax),
    });
    setError('');
  }

  // Parses + validates the form, returning either { values } or { error }.
  function validate() {
    const label = form.label.trim();
    const unit = form.unit.trim();
    const rangeMin = parseFloat(form.rangeMin);
    const rangeMax = parseFloat(form.rangeMax);
    const safeMin = parseFloat(form.safeMin);
    const safeMax = parseFloat(form.safeMax);

    if (!label) return { error: 'Label is required.' };
    if (!unit) return { error: 'Unit is required.' };
    if ([rangeMin, rangeMax, safeMin, safeMax].some(Number.isNaN)) {
      return { error: 'Range and safe values must be numbers.' };
    }
    if (rangeMin >= rangeMax) return { error: 'Range min must be less than range max.' };
    if (safeMin > safeMax) return { error: 'Safe min must not be greater than safe max.' };
    if (safeMin < rangeMin || safeMax > rangeMax) {
      return { error: 'Safe range must fall within the overall range.' };
    }

    return { values: { label, unit, rangeMin, rangeMax, safeMin, safeMax } };
  }

  async function handleSaveAsProfile() {
    const result = validate();
    if (result.error) { setError(result.error); return; }
    const name = newProfileName.trim();
    if (!name) { setError('Enter a name to save this profile.'); return; }
    try {
      await onSaveProfile({ name, ...result.values });
      setNewProfileName('');
      setError('');
      setProfileMsg(`Saved "${name}" to profiles.`);
    } catch (e) {
      setError(`Could not save the profile: ${e.message}`);
    }
  }

  async function handleDelete(id) {
    try { await onDeleteProfile(id); setError(''); }
    catch (e) { setError(`Could not delete the profile: ${e.message}`); }
  }

  async function handleSubmit() {
    const result = validate();
    if (result.error) { setError(result.error); return; }
    setSaving(true);
    try { await onSave(result.values); }
    catch (e) { setError(`Could not save: ${e.message}`); setSaving(false); }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <span className="modal-title">Edit Sensor</span>
          <button className="modal-close-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>

        <div className="modal-body">
          {/* Load from a saved profile */}
          <div className="form-field">
            <label>Load from Saved Profile</label>
            <select
              className="input-field"
              value={selectedProfileId}
              onChange={e => handleApplyProfile(e.target.value)}
            >
              <option value="">— Select a profile —</option>
              {profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>

          <hr className="divider" />

          <div className="form-field">
            <label>Sensor Label</label>
            <input className="input-field" value={form.label}
              onChange={e => setField('label', e.target.value)} placeholder="e.g. Dissolved Oxygen" />
          </div>
          <div className="form-field">
            <label>Unit</label>
            <input className="input-field" value={form.unit}
              onChange={e => setField('unit', e.target.value)} placeholder="e.g. mg/L" />
          </div>
          <div className="form-field">
            <label>Range (min – max)</label>
            <div className="cal-row">
              <input className="input-field" type="number" value={form.rangeMin}
                onChange={e => setField('rangeMin', e.target.value)} placeholder="Min" />
              <input className="input-field" type="number" value={form.rangeMax}
                onChange={e => setField('rangeMax', e.target.value)} placeholder="Max" />
            </div>
          </div>
          <div className="form-field">
            <label>Safe Range (min – max)</label>
            <div className="cal-row">
              <input className="input-field" type="number" value={form.safeMin}
                onChange={e => setField('safeMin', e.target.value)} placeholder="Min" />
              <input className="input-field" type="number" value={form.safeMax}
                onChange={e => setField('safeMax', e.target.value)} placeholder="Max" />
            </div>
          </div>

          {error && <p className="modal-error">{error}</p>}

          <hr className="divider" />

          {/* Save current values as a new reusable profile */}
          <div className="form-field">
            <label>Save Current Values as Profile</label>
            <div className="cal-row">
              <input className="input-field" value={newProfileName}
                onChange={e => { setNewProfileName(e.target.value); setProfileMsg(''); }}
                placeholder="Profile name (e.g. Dissolved Oxygen mg/L)" />
              <button className="detect-btn" onClick={handleSaveAsProfile}>Save</button>
            </div>
            {profileMsg && <p className="modal-success">{profileMsg}</p>}
          </div>

          {profiles.length > 0 && (
            <div className="saved-profile-list">
              {profiles.map(p => (
                <div className="saved-profile-row" key={p.id}>
                  <span>{p.name}</span>
                  <button className="dp-del" title="Delete profile"
                    onClick={() => handleDelete(p.id)}>✕</button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" onClick={handleSubmit} disabled={saving}>
            {saving ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Sensor Detail Page ───────────────────────────────────────────────────────
export default function SensorDetail({ device, module, port, onBack, onUpdatePort }) {
  const { value, unit, rangeMin, rangeMax, safeMin, safeMax, status } = port;
  const label = port.label || `Channel ${port.id}`;
  const history = port.history ?? [];

  // Data History table: one page of the port's STORED readings from the
  // server, newest first (port.history above is only the recent tail for the
  // chart). Re-fetched whenever a new reading arrives, so page 1 stays live.
  const [page, setPage] = useState({ rows: [], total: 0 });
  const [offset, setOffset] = useState(0);
  const [size, setSize] = useState(25);
  const [pageBusy, setPageBusy] = useState(true);
  const [pageError, setPageError] = useState(null);
  const newest = history[history.length - 1]?.timestamp;
  useEffect(() => {
    let alive = true;
    fetchReadingsPage({ deviceId: device.id, moduleId: module.id, portId: port.id, limit: size, offset })
      .then((d) => { if (alive) { setPage({ rows: d?.readings ?? [], total: d?.total ?? 0 }); setPageError(null); } })
      .catch((e) => { if (alive) setPageError(e.message || 'Could not load the readings.'); })
      .finally(() => { if (alive) setPageBusy(false); });
    return () => { alive = false; };
  }, [device.id, module.id, port.id, size, offset, newest]);

  const [showEditModal, setShowEditModal] = useState(false);
  const [exportRange, setExportRange] = useState('24h');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState(null);
  const [saved, setSaved] = useState([]);
  const profiles = saved;

  useEffect(() => {
    let alive = true;
    fetchSensorProfiles().then((rows) => { if (alive) setSaved(rows); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  // Both throw on failure; the form shows the message.
  async function handleSaveProfile(profile) {
    const row = await createSensorProfile(profile);
    setSaved(prev => [...prev.filter(p => p.name !== row.name), row]);
  }

  async function handleDeleteProfile(id) {
    await deleteSensorProfile(id);
    setSaved(prev => prev.filter(p => p.id !== id));
  }

  async function handleSaveSensor(values) {
    await onUpdatePort?.(values);
    setShowEditModal(false);
  }

  function download(data, suffix) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${label.replace(/\s+/g, '_')}_${suffix}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // The rows on screen are only the latest few; a range asks the server for
  // every stored reading of this port in that window.
  async function handleExport() {
    const [key, , ms] = EXPORT_RANGES.find(([k]) => k === exportRange);
    if (ms == null) { download(page.rows, 'history'); return; }
    setExporting(true); setExportError(null);
    try {
      const since = new Date(Date.now() - ms).toISOString();
      const data = await fetchReadings({ deviceId: device.id, moduleId: module.id, portId: port.id, since });
      download({ sensor: label, unit: port.unit ?? null, ...data }, key);
      if (data.truncated) setExportError(`Only the first ${data.count.toLocaleString()} readings were exported; choose a shorter range for the rest.`);
    } catch (e) {
      setExportError(`Export failed: ${e.message}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      {/* Header */}
      <div className="detail-header">
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 0, flex: 1 }}>
          <button className="back-btn" onClick={onBack}>
            ← Back
          </button>
          <div className="detail-title-group">
            <h1 className="detail-title">{label} — Sensor Details</h1>
            <p className="detail-subtitle">
              {module.name} · Port {port.id}
            </p>
          </div>
        </div>
        <button className="edit-sensor-btn" onClick={() => setShowEditModal(true)}>Edit Sensor</button>
      </div>

      {showEditModal && (
        <EditSensorModal
          port={port}
          profiles={profiles}
          onSaveProfile={handleSaveProfile}
          onDeleteProfile={handleDeleteProfile}
          onSave={handleSaveSensor}
          onClose={() => setShowEditModal(false)}
        />
      )}

      {/* Three-column cards row */}
      <div className="detail-cards-row">
        {/* 1. Sensor Reading */}
        <div className="detail-card">
          <div className="detail-card-title">Sensor Reading</div>
          <GaugeCard port={port} boardActive={module.active !== false} />
          <div className="reading-range">
            <span>Range: {rangeMin}–{rangeMax} {unit}</span><br />
            <span>Safe: {safeMin}–{safeMax} {unit}</span>
          </div>
        </div>

        {/* 2. Data Trend Tracker */}
        <div className="detail-card">
          <div className="detail-card-title">Data Trend Tracker</div>
          <TrendChart history={history} rangeMin={rangeMin} rangeMax={rangeMax} />
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 11, color: 'var(--text-3)' }}>
            <span>{history[0]?.timestamp}</span>
            <span>{history[history.length - 1]?.timestamp}</span>
          </div>
        </div>

        {/* 3. Real-Time Value */}
        <div className="detail-card">
          <div className="detail-card-title">Real Time Value</div>
          <div className="rtv-display">
            {value}
            <span className="rtv-unit">{unit}</span>
          </div>
          <span className={`status-badge ${status}`}>{statusLabel(status, port.code)}</span>
          {(() => {
            const w = windowLine(history[history.length - 1]);
            return w && (
              <div style={{ marginTop: 6, fontSize: 11.5, color: w.low ? '#B45309' : 'var(--text-3)' }}
                   title={w.low ? 'Fewer samples than seconds in this window: reads failed or the board was replugged' : 'Latest window'}>
                {w.text}
              </div>
            );
          })()}
          <div style={{ marginTop: 12, fontSize: 12, color: 'var(--text-3)' }}>
            <div>Device: {device.name}</div>
            <div>Comm: {device.commMode}</div>
            {device.rssi && <div>RSSI: {device.rssi} dBm</div>}
          </div>
        </div>
      </div>

      {/* Data History */}
      <div className="detail-history">
        <div className="history-header">
          <span className="history-title">
            Data History
            <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--text-3)' }}>
              {pageBusy ? 'Loading…' : `${page.total.toLocaleString()} stored reading${page.total === 1 ? '' : 's'}`}
            </span>
          </span>
          <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <select className="export-btn" value={exportRange} disabled={exporting}
              aria-label="Export range" onChange={(e) => setExportRange(e.target.value)}>
              {EXPORT_RANGES.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
            </select>
            <button className="export-btn" onClick={handleExport} disabled={exporting}>
              {exporting ? 'Exporting\u2026' : '\u2193 Export JSON'}
            </button>
          </span>
        </div>
        {exportError && <div className="auth-error" style={{ margin: '0 0 10px' }}>{exportError}</div>}
        {pageError && <div className="auth-error" style={{ margin: '0 0 10px' }}>{pageError}</div>}
        <table className="data-table">
          <thead>
            <tr>
              <th>Timestamp</th>
              <th>Value</th>
              <th>Min / Max</th>
              <th title="Samples averaged / seconds in the window">Samples</th>
              <th>Status</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {!pageBusy && page.rows.length === 0 && (
              <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text-3)' }}>No stored readings yet.</td></tr>
            )}
            {page.rows.map((row) => (
              <tr key={row.timestamp}>
                <td className="mono">{new Date(row.timestamp).toLocaleString()}</td>
                <td className="mono">{row.value ?? '—'} {row.value != null && unit}</td>
                <td className="mono">{row.min != null && row.max != null ? `${fmt(row.min)} – ${fmt(row.max)}` : '—'}</td>
                <td className="mono" style={{ color: windowLine(row)?.low ? '#B45309' : undefined }}>
                  {row.n != null ? `${row.n}${row.winMs ? `/${Math.round(row.winMs / 1000)}` : ''}` : '—'}
                </td>
                <td><span className={`status-badge ${row.status}`}>{statusLabel(row.status, row.code)}</span></td>
                <td>
                  {row.source === 'local'
                    ? <span className="source-badge backup" title="Received through the on-site broker by the laptop server, then synced to the cloud">On-site broker</span>
                    : <span className="source-badge live" title="Received through the cloud broker">Cloud broker</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager total={page.total} offset={offset} size={size} busy={pageBusy}
          onOffset={(o) => { setPageBusy(true); setOffset(o); }}
          onSize={(n) => { setPageBusy(true); setSize(n); setOffset(0); }} />
      </div>
    </div>
  );
}
