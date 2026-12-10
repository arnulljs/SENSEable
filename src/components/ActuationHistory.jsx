import { useState, useEffect, useCallback, useMemo } from 'react';
import { fetchActuations } from '../api';
import Pager from './Pager';
import { fmtDuration, fmtStrength, toCsv } from '../lib/actuationFormat';

// ─── Actuation history ───────────────────────────────────────────────────────
// Panel recommendation: a log for actuation like the one sensors have. One row
// per command sent to an output: when it was sent, by whom, at what strength,
// for how long it was asked to run, how long it actually ran, and whether it
// ran to the end. Everything is derived server-side (API migration 029,
// actuation_history()), so this component only fetches, filters and renders.

const RANGES = [
  ['1h', 'Last hour', 3600e3],
  ['24h', 'Last 24 hours', 86400e3],
  ['7d', 'Last 7 days', 7 * 86400e3],
  ['30d', 'Last 30 days', 30 * 86400e3],
  ['all', 'All time', null],
];
const REFRESH_MS = 10_000;
const MAX_ROWS = 5000;          // how far back the server's history function reaches

// result → badge class + plain-language explanation (tooltip)
const RESULTS = {
  completed: ['Normal', 'Ran for the full requested time and switched off on its own.'],
  stopped: ['Normal', 'Ran until a Stop command switched it off.'],
  replaced: ['Normal', 'Held on until a newer Start changed its settings.'],
  done: ['Normal', 'Stop command carried out by the node.'],
  running: ['offline', 'The output is on right now.'],
  pending: ['offline', 'Sent; waiting for the node to answer.'],
  'no completion report': ['Warning', 'It started, but the node never reported the end. The output most likely switched off on its own timer; the report was lost.'],
  'stopped early': ['Fault', 'A Stop command cut the timed run short.'],
  'replaced early': ['Fault', 'A newer Start cut the timed run short.'],
  failed: ['Fault', 'The node could not carry out the command.'],
  expired: ['Fault', 'The node received it more than 5 minutes after it was sent and ignored it on purpose.'],
  'not delivered': ['Fault', 'Never reached the broker; the cloud bridge stops retrying after 270 s.'],
  'no response': ['Fault', 'Delivered, but the node never answered within 5 minutes.'],
};

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—');
const completeText = (c) => (c === true ? 'Complete' : c === false ? 'Incomplete' : '—');
const viaText = (v) => ({ cloud: 'remote', edge: 'on-site', system: 'automatic' }[v] ?? v ?? '');

function save(content, type, filename) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export default function ActuationHistory({ devices = [], orgName = 'organization' }) {
  const [deviceId, setDeviceId] = useState('');
  const [port, setPort] = useState('');
  const [range, setRange] = useState('24h');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState(null);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [size, setSize] = useState(25);
  const [exporting, setExporting] = useState(false);

  const outputs = useMemo(() => {
    const d = devices.find((x) => x.id === deviceId);
    const list = d ? d.actuators ?? [] : devices.flatMap((x) => x.actuators ?? []);
    return [...new Set(list.map((a) => a.port))].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
  }, [devices, deviceId]);

  const query = useCallback(() => {
    const ms = RANGES.find(([k]) => k === range)?.[2];
    return {
      deviceId: deviceId || undefined,
      port: port || undefined,
      since: ms ? new Date(Date.now() - ms).toISOString() : undefined,
    };
  }, [deviceId, port, range]);

  const load = useCallback(async () => {
    try {
      const data = await fetchActuations({ ...query(), limit: size, offset });
      setRows(data?.actuations ?? []);
      setTotal(data?.total ?? data?.count ?? 0);
      setError('');
      setUpdatedAt(Date.now());
    } catch (e) {
      setError(e.message || 'Could not load the actuation history.');
    } finally {
      setLoading(false);
    }
  }, [query, size, offset]);

  // Exports cover every row the filters match, not just the page on screen.
  async function exportAll(kind) {
    setExporting(true);
    try {
      const all = (await fetchActuations({ ...query(), limit: MAX_ROWS }))?.actuations ?? [];
      if (kind === 'csv') save(toCsv(all), 'text/csv', `${base}.csv`);
      else save(JSON.stringify({ organization: orgName, exportedAt: new Date().toISOString(), count: all.length, actuations: all }, null, 2), 'application/json', `${base}.json`);
    } catch (e) {
      setError(e.message || 'Could not export the actuation history.');
    } finally {
      setExporting(false);
    }
  }

  // Load on filter change, then refresh while the tab is open so a running
  // output's on-time and result keep up without a manual reload.
  useEffect(() => {
    let alive = true;
    const run = () => { if (alive) load(); };
    run();
    const t = setInterval(run, REFRESH_MS);
    return () => { alive = false; clearInterval(t); };
  }, [load]);

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const base = `actuation-history_${String(orgName).replace(/\W+/g, '_')}_${stamp}`;

  return (
    <div>
      <div className="history-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span className="history-title">
          Actuation History
          <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--text-3)' }}>
            {loading ? 'Loading…' : `${total.toLocaleString()} command${total === 1 ? '' : 's'}`}
            {updatedAt ? ` · updated ${new Date(updatedAt).toLocaleTimeString()}` : ''}
          </span>
        </span>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <select className="export-btn" aria-label="Node" value={deviceId}
            onChange={(e) => { setDeviceId(e.target.value); setPort(''); setOffset(0); }}>
            <option value="">All nodes</option>
            {devices.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.nodeId})</option>)}
          </select>
          <select className="export-btn" aria-label="Output" value={port} onChange={(e) => { setPort(e.target.value); setOffset(0); }}>
            <option value="">All outputs</option>
            {outputs.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
          <select className="export-btn" aria-label="Time range" value={range} onChange={(e) => { setRange(e.target.value); setOffset(0); }}>
            {RANGES.map(([k, text]) => <option key={k} value={k}>{text}</option>)}
          </select>
          <button className="export-btn" onClick={load}>↻ Refresh</button>
          <button className="export-btn" disabled={!total || exporting} onClick={() => exportAll('csv')}>↓ CSV</button>
          <button className="export-btn" disabled={!total || exporting} onClick={() => exportAll('json')}>↓ JSON</button>
        </span>
      </div>

      {error && <div className="auth-error" style={{ margin: '0 0 10px' }}>{error}</div>}

      <div style={{ overflowX: 'auto' }}>
        <table className="data-table" style={{ minWidth: 980 }}>
          <thead>
            <tr>
              <th>Sent</th>
              <th>Output</th>
              <th>Action</th>
              <th>Strength</th>
              <th title="Auto-off time requested; hold = stays on until the next command">Requested</th>
              <th title="How long the output was actually on">Ran</th>
              <th>Result</th>
              <th>Issued by</th>
            </tr>
          </thead>
          <tbody>
            {!loading && rows.length === 0 && (
              <tr><td colSpan={8} style={{ textAlign: 'center', color: 'var(--text-3)' }}>
                No actuation commands in this range.
              </td></tr>
            )}
            {rows.map((r) => {
              const [cls, why] = RESULTS[r.result] ?? ['offline', r.result];
              const times = [
                `Sent: ${fmtTime(r.sentAt)}`,
                `Delivered to broker: ${fmtTime(r.deliveredAt)}`,
                `Output on (ack): ${fmtTime(r.startedAt)}`,
                `Output off (ack): ${fmtTime(r.endedAt)}`,
                `Command id: ${r.cid}`,
              ].join('\n');
              return (
                <tr key={r.id} title={times}>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>{fmtTime(r.sentAt)}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.actuatorName ?? r.output}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{r.output} · {r.deviceName ?? r.nodeId}</div>
                  </td>
                  <td>{r.kind === 'stop' ? 'Stop' : 'Start'}</td>
                  <td className="mono">{fmtStrength(r)}</td>
                  <td className="mono">{r.kind === 'stop' ? '—' : (r.requestedMs ? fmtDuration(r.requestedMs) : 'hold')}</td>
                  <td className="mono" title={r.ranSource ? `Measured by ${r.ranSource}` : undefined}>
                    {fmtDuration(r.ranMs)}
                    {r.ranSource === 'so far' ? ' so far' : ''}
                    {r.ranSource === 'ack arrival' ? ' ≈' : ''}
                  </td>
                  <td>
                    <span className={`status-badge ${cls}`} title={r.ackMessage ? `${why}\nNode: ${r.ackMessage}` : why}>
                      {r.result}
                    </span>
                    <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 2 }}>{completeText(r.complete)}</div>
                  </td>
                  <td>
                    <div>{r.issuedBy ?? (r.issuedVia === 'system' ? 'System' : 'Unknown')}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                      {[r.issuedByRole, viaText(r.issuedVia)].filter(Boolean).join(' · ')}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager total={total} offset={offset} size={size} reachable={MAX_ROWS} busy={loading}
        onOffset={setOffset} onSize={(n) => { setSize(n); setOffset(0); }} />
      <p style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 8 }}>
        Hover a row for its delivery and ack times. “Ran” uses the node’s own clock when it is synced
        (accurate to milliseconds); ≈ marks times taken from ack arrival, which include network delay.
      </p>
    </div>
  );
}
