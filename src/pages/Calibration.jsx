import { useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { connectRig, serialSupported } from '../lib/calRig';
import {
  fetchFormulas, createFormula, deleteFormula as apiDeleteFormula,
  isReadOnlyTier,
} from '../api';

// Stable identity: a fresh [] on each render would change hook dependency
// identity every pass, defeating the memoisation below.
const EMPTY = [];


// ── simple linear regression helper ──────────────────────────────────────────
function linearRegression(points) {
  const n = points.length;
  if (n < 2) return null;
  const sumX  = points.reduce((s, p) => s + p.adc, 0);
  const sumY  = points.reduce((s, p) => s + p.unit, 0);
  const sumXY = points.reduce((s, p) => s + p.adc * p.unit, 0);
  const sumX2 = points.reduce((s, p) => s + p.adc * p.adc, 0);
  const denom = n * sumX2 - sumX * sumX;
  if (denom === 0) return null;
  const slope     = (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  const yBar  = sumY / n;
  const ssTot = points.reduce((s, p) => s + Math.pow(p.unit - yBar, 2), 0);
  const ssRes = points.reduce((s, p) => s + Math.pow(p.unit - (slope * p.adc + intercept), 2), 0);
  const r2    = ssTot === 0 ? 1 : 1 - ssRes / ssTot;
  return { slope, intercept, r2 };
}

// ── preset formulas for Guided mode ──────────────────────────────────────────
const PRESETS = [
  { label: 'DO (Dissolved Oxygen)', formula: 'x * 0.0021 - 0.38' },
  { label: 'Temperature (NTC)',     formula: '(x * 0.003906) - 40.0' },
  { label: 'Salinity (EC probe)',   formula: 'x * 0.05182 + 0.0' },
  { label: 'pH (atlas scientific)', formula: 'x * (-0.001693) + 14.011' },
];

// One line for the formula bank: how the formula was obtained.
function describeCalibration(c) {
  const n = c.points?.length ?? 0;
  const parts = [
    { unguided: 'Regression', '1-point': '1-point', '2-point': '2-point', preset: 'Preset', custom: 'Custom' }[c.method] ?? c.method,
    n ? `${n} point${n === 1 ? '' : 's'}` : null,
    c.r2 != null ? `R² ${(c.r2 * 100).toFixed(2)}%` : null,
    c.rig_id ? c.rig_id : (n ? 'entered by hand' : null),
    c.calibrated_at ? new Date(c.calibrated_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null,
  ];
  return parts.filter(Boolean).join(' · ');
}

// ── icons ─────────────────────────────────────────────────────────────────────
const IconOverview = () => (
  <svg viewBox="0 0 16 16" fill="currentColor" width={15} height={15}>
    <rect x="1" y="1" width="6" height="6" rx="1"/>
    <rect x="9" y="1" width="6" height="6" rx="1"/>
    <rect x="1" y="9" width="6" height="6" rx="1"/>
    <rect x="9" y="9" width="6" height="6" rx="1"/>
  </svg>
);
const IconMap = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
       strokeLinecap="round" strokeLinejoin="round" width={15} height={15}>
    <path d="M1 3.5l4.5-2 5 2 4.5-2V12.5l-4.5 2-5-2-4.5 2V3.5z"/>
    <line x1="5.5" y1="1.5" x2="5.5" y2="12"/>
    <line x1="10.5" y1="3.5" x2="10.5" y2="13.5"/>
  </svg>
);

// ─────────────────────────────────────────────────────────────────────────────
// `devices` arrives as a prop, already filtered down to the signed-in user's
// organization by App.jsx. Everything below this line is unchanged: the
// "hard rule" that this page only ever derives its board/channel list from
// whatever `devices` it's handed is exactly what makes tenant-scoping a
// one-line change here.
export default function Calibration({
  devices: devicesProp,
  onAssignFormula,          // (deviceId, moduleId, portId, label|null) => Promise — App owns device state
}) {
  const devices = devicesProp ?? EMPTY;

  // ── Calibration Module state ──────────────────────────────────────────────
  const [ready, setReady]           = useState(false);
  const [calMode, setCalMode]       = useState('unguided');

  // The ESP8266 calibration rig over Web Serial (lib/calRig.js). Each Measure
  // asks it for a 20-sample average on A0; `readings` keeps the last reading per
  // input so a saved formula records the rig, counts and millivolts it came from.
  const { currentOrg } = useAuth();
  const tenantTid = currentOrg?.tid ?? null;
  const [rig, setRig]             = useState(null);
  const [rigId, setRigId]         = useState('');
  const [rigErr, setRigErr]       = useState('');
  const [measuring, setMeasuring] = useState(null);
  const [readings, setReadings]   = useState({});
  const rigRef = useRef(null);
  useEffect(() => () => { rigRef.current?.close(); }, []);

  // Unguided state
  const [unitInput, setUnitInput]       = useState('');
  const [adcInput, setAdcInput]         = useState('');
  const [dataPoints, setDataPoints]     = useState([]);
  const [regression, setRegression]     = useState(null);
  const [formulaLabel, setFormulaLabel] = useState('');
  const [savedMsg, setSavedMsg]         = useState('');

  // Guided state
  const [guidedType, setGuidedType]     = useState('2-point');
  const [g1Known, setG1Known]           = useState('');
  const [g1Adc, setG1Adc]               = useState('');
  const [g2Low, setG2Low]               = useState('');
  const [g2LowAdc, setG2LowAdc]         = useState('');
  const [g2High, setG2High]             = useState('');
  const [g2HighAdc, setG2HighAdc]       = useState('');
  const [guidedPreset, setGuidedPreset] = useState(PRESETS[0].label);
  const [customExpr, setCustomExpr]     = useState('');
  const [guidedResult, setGuidedResult] = useState(null);
  const [guidedLabel, setGuidedLabel]   = useState('');

  // ── Manage Formulas state ─────────────────────────────────────────────────
  // Loaded from the API (null until the first answer). The formula bank is a REAL
  // server-side resource (calibration_formulas), not local scratch state — a
  // formula saved here is what the ingest pipeline evaluates against incoming
  // ADC counts. Channel assignments are not kept here at all: each port in
  // `devices` carries its own formulaLabel, so a channel is always named by its
  // node as well as its board address (every ADS1115 defaults to 0x48).
  const [loaded, setLoaded]               = useState(null);   // null = loading
  const formulas = loaded ?? EMPTY;
  const [syncErr, setSyncErr]             = useState('');
  const [busy, setBusy]                   = useState(false);

  // Pull the organization's bank on mount. On failure keep whatever was last
  // loaded (nothing, on a first load) and say so: no placeholder formulas are
  // ever shown, because a formula listed here is one an operator can assign.
  const hydrate = useCallback(async () => {
    try {
      const f = await fetchFormulas();
      setLoaded(Array.isArray(f) ? f : []);
      setSyncErr('');
    } catch (e) {
      setLoaded((prev) => prev ?? []);
      setSyncErr(`Could not load the formula bank from the server (${e.message})`);
    }
  }, []);

  useEffect(() => { hydrate(); }, [hydrate]);
  // Every board reported by any ESP32 node starts expanded — computed from
  // `devices` rather than a hardcoded board id, so this stays correct
  // regardless of how many boards are actually connected.
  // Keyed by node AND board: two nodes can both have a board at 0x48.
  const [boardExpanded, setBoardExpanded] = useState(() =>
    devices.reduce((acc, d) => {
      d.modules.forEach(m => { acc[`${d.id}|${m.id}`] = true; });
      return acc;
    }, {})
  );

  // ── Helpers: Unguided ────────────────────────────────────────────────────
  // ── Helpers: calibration rig ─────────────────────────────────────────────
  async function connect() {
    setRigErr('');
    try {
      const r = await connectRig({ onClose: () => { rigRef.current = null; setRig(null); setRigErr('Calibration rig disconnected.'); } });
      rigRef.current = r; setRig(r);
    } catch (e) {
      if (e?.name !== 'NotFoundError') setRigErr(e.message);   // NotFoundError = picker cancelled
    }
  }
  async function disconnect() {
    const r = rigRef.current; rigRef.current = null; setRig(null);
    await r?.close();
  }
  // Fills one ADC input from the rig. `key` names the input (unguided, g1, g2lo, g2hi).
  async function measure(key, setAdc) {
    if (!rig) { setRigErr('Connect the calibration rig first.'); return; }
    if (!tenantTid) { setRigErr('This organization has no Tenant ID yet, so the rig will refuse the request.'); return; }
    setMeasuring(key); setRigErr('');
    try {
      const m = await rig.measure({ tenantId: tenantTid });
      setAdc(String(m.rawAdc));
      setReadings(prev => ({ ...prev, [key]: m }));
      if (m.rigId) setRigId(m.rigId);
    } catch (e) {
      setRigErr(e.message);
    } finally {
      setMeasuring(null);
    }
  }
  // The rig reading behind an input, if its count is still what was measured
  // (typing over it turns the point into a manual one).
  const readingFor = (key, adc) => (readings[key] && String(readings[key].rawAdc) === String(adc) ? readings[key] : null);
  const pointRecord = (unit, adc, key) => ({
    unit: Number(unit), raw_adc: Number(adc), millivolts: readingFor(key, adc)?.millivolts ?? null,
  });

  function addDataPoint() {
    const u = parseFloat(unitInput), a = parseFloat(adcInput);
    if (isNaN(u) || isNaN(a)) return;
    const mv = readingFor('unguided', adcInput)?.millivolts ?? null;
    setDataPoints(prev => [...prev, { unit: u, adc: a, mv }]);
    setUnitInput(''); setAdcInput('');
    setRegression(null); setSavedMsg('');
  }

  function removeDataPoint(idx) {
    setDataPoints(prev => prev.filter((_, i) => i !== idx));
    setRegression(null); setSavedMsg('');
  }

  function runRegression() {
    if (dataPoints.length < 2) return;
    setRegression(linearRegression(dataPoints));
    setSavedMsg('');
  }

  function buildUnguidedFormula() {
    if (!regression) return '';
    const { slope, intercept } = regression;
    const op = intercept >= 0 ? '+' : '-';
    return `x * ${slope.toExponential(6)} ${op} ${Math.abs(intercept).toExponential(6)}`;
  }

  // Persist a formula to the bank. Server-first, NOT optimistic: the backend
  // validates the expression through the hardened mathjs evaluator, and a
  // formula that looked saved but was rejected would silently produce wrong
  // engineering values on every subsequent reading. Better to fail visibly.
  //
  // POST /formulas upserts by label, so re-saving an existing label edits it —
  // which is the behaviour the two callers below already assumed locally.
  async function persistFormula(label, formula, calibration = null) {
    const saved = await createFormula(label, formula, calibration);
    // Re-read rather than splicing the response in: the bank is small enough
    // that a round trip is cheaper than reconciling two sources of truth.
    await hydrate();
    return saved;
  }

  async function saveUnguidedFormula() {
    if (!regression || !formulaLabel.trim()) return;
    const label = formulaLabel.trim();
    const formula = buildUnguidedFormula();
    setBusy(true);
    try {
      const measured = dataPoints.some(p => p.mv != null);
      await persistFormula(label, formula, {
        method: 'unguided', rig_id: measured ? rigId || null : null, r2: regression.r2,
        points: dataPoints.map(p => ({ unit: p.unit, raw_adc: p.adc, millivolts: p.mv ?? null })),
      });
      setSavedMsg(`"${label}" saved successfully.`);
      setDataPoints([]); setRegression(null); setFormulaLabel('');
      setUnitInput(''); setAdcInput('');
    } catch (e) {
      setSavedMsg(`Could not save "${label}" — ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  // ── Helpers: Guided ──────────────────────────────────────────────────────
  function runGuided() {
    let result = null;
    if (guidedType === '1-point') {
      const known = parseFloat(g1Known), raw = parseFloat(g1Adc);
      if (!isNaN(known) && !isNaN(raw) && raw !== 0) {
        result = { formula: `x * ${(known / raw).toExponential(6)}` };
      }
    } else if (guidedType === '2-point') {
      const yLo = parseFloat(g2Low), xLo = parseFloat(g2LowAdc);
      const yHi = parseFloat(g2High), xHi = parseFloat(g2HighAdc);
      if ([yLo, xLo, yHi, xHi].every(v => !isNaN(v)) && xHi !== xLo) {
        const slope = (yHi - yLo) / (xHi - xLo);
        const intercept = yLo - slope * xLo;
        const op = intercept >= 0 ? '+' : '-';
        result = { formula: `x * ${slope.toExponential(6)} ${op} ${Math.abs(intercept).toExponential(6)}` };
      }
    } else if (guidedType === 'preset') {
      const found = PRESETS.find(p => p.label === guidedPreset);
      if (found) result = { formula: found.formula };
    } else if (guidedType === 'custom') {
      if (customExpr.trim()) result = { formula: customExpr.trim() };
    }
    setGuidedResult(result);
  }

  async function saveGuidedFormula() {
    if (!guidedResult || !guidedLabel.trim()) return;
    const label = guidedLabel.trim();
    setBusy(true);
    try {
      const points = guidedType === '1-point' ? [pointRecord(g1Known, g1Adc, 'g1')]
        : guidedType === '2-point' ? [pointRecord(g2Low, g2LowAdc, 'g2lo'), pointRecord(g2High, g2HighAdc, 'g2hi')]
        : [];
      const measured = points.some(p => p.millivolts != null);
      await persistFormula(label, guidedResult.formula, {
        method: guidedType, rig_id: measured ? rigId || null : null, points,
      });
      setSavedMsg(`"${label}" saved successfully.`);
      setGuidedResult(null); setGuidedLabel('');
      setG1Known(''); setG1Adc('');
      setG2Low(''); setG2LowAdc(''); setG2High(''); setG2HighAdc('');
      setCustomExpr('');
    } catch (e) {
      setSavedMsg(`Could not save "${label}" — ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  // ── Helpers: Assignments ─────────────────────────────────────────────────
  // Assign (or clear) a formula from the bank directly onto a channel —
  // commits immediately, no separate edit/save step.
  // Optimistic here, unlike formula saves: the dropdown is a direct
  // manipulation control and a lagging select feels broken. The value is also
  // already known-good (it comes from the bank), so the only failure mode is a
  // transport error — which we undo.
  async function assignChannel(board, portId, label) {
    if (typeof onAssignFormula !== 'function') return;
    setSyncErr('');
    try {
      await onAssignFormula(board.deviceId, board.id, portId, label || null);
    } catch (e) {
      setSyncErr(`Could not assign ${portId} on ${board.deviceName} — ${e.message}`);
    }
  }

  // Delete a formula from the bank.
  //
  // The cascade matters: the backend clears the formula_label from any port
  // that referenced it, so a channel can never be left pointing at a formula
  // that no longer exists — which would leave the ingest pipeline with no way
  // to convert that channel's ADC counts. We re-read afterwards rather than
  // mirroring that cascade locally, because the server is the one that knows
  // which ports were actually touched.
  async function removeFormula(f) {
    setBusy(true);
    try {
      await apiDeleteFormula(f.id);
      await hydrate();
      setSyncErr('');
    } catch (e) {
      setSyncErr(`Could not delete "${f.label}" — ${e.message}`);
    } finally {
      setBusy(false);
    }
  }

  // ── Derived ──────────────────────────────────────────────────────────────
  const allBoards = devices.flatMap(d => d.modules.map(m => ({ ...m, deviceId: d.id, deviceName: d.name, key: `${d.id}|${m.id}` })));

  // ── Render ───────────────────────────────────────────────────────────────
  return (
    <div>
      {/* ── Page header ── */}
      <div className="page-header">
        <h1 className="page-title">Calibration</h1>
        <div className="tabs">
          <button className="tab-btn"><IconOverview /> Overview</button>
          <button className="tab-btn"><IconMap /> Interactive Map</button>
        </div>
      </div>

      <div className="page-body">
        {isReadOnlyTier && (
          <div style={{
            marginBottom: 12, padding: '9px 12px', borderRadius: 6,
            background: 'rgba(37,99,235,0.08)', border: '1px solid rgba(37,99,235,0.25)',
            fontSize: 12.5, color: 'var(--text-2)',
          }}>
            <strong>Remote monitoring view.</strong> Calibration is applied on the
            on-site server, which owns the sensors. You can review the formula bank
            and channel assignments here, but not change them.
          </div>
        )}
        {syncErr && (
          <div style={{
            marginBottom: 12, padding: '9px 12px', borderRadius: 6,
            background: 'rgba(234,179,8,0.10)', border: '1px solid rgba(234,179,8,0.30)',
            fontSize: 12.5, color: 'var(--text-2)',
          }}>
            {syncErr}
          </div>
        )}
        <div className="cal-layout">

          {/* ── LEFT: Calibration Module ──────────────────────────────── */}
          <div className="cal-card">
            {/* Card header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
              <span className="cal-card-title" style={{ margin: 0 }}>Calibration Module</span>
              <button
                onClick={() => setReady(r => !r)}
                style={{
                  padding: '4px 11px', borderRadius: 4, border: 'none',
                  fontSize: 12, fontWeight: 600, cursor: 'pointer',
                  background: ready ? '#DCFCE7' : '#F3F4F6',
                  color: ready ? '#15803D' : '#6B7280',
                }}
              >
                {ready ? '✓ Edit Ready' : '○ Not Ready'}
              </button>
            </div>

            {/* Calibration rig (ESP8266 over USB, Web Serial) */}
            <div className="detect-row">
              <div className="field">
                <label>Calibration Rig</label>
                <div className="input-field" style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'var(--bg)' }}>
                  <span className={`status-dot ${rig ? 'online' : 'offline'}`} />
                  <span style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {rig ? (rigId || 'Connected — press Measure') : 'Not connected'}
                  </span>
                </div>
              </div>
              {rig
                ? <button className="detect-btn" onClick={disconnect}>Disconnect</button>
                : <button className="detect-btn" onClick={connect} disabled={!serialSupported}>Connect</button>}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-3)', margin: '-4px 0 12px' }}>
              Rig channel <strong>A0</strong> · 20-sample average · requests carry Tenant ID{' '}
              <span style={{ fontFamily: 'var(--font-mono)' }}>{tenantTid ?? '—'}</span>
            </div>
            {!serialSupported && (
              <div className="rig-note">
                This browser can&rsquo;t talk to USB devices. Use Chrome or Edge on a computer to measure with the
                rig, or type ADC counts in by hand.
              </div>
            )}
            {rigErr && <div className="rig-note rig-err">{rigErr}</div>}

            {/* Mode tabs */}
            <div className="cal-tabs">
              <button className={`cal-tab${calMode === 'guided' ? ' active' : ''}`}
                onClick={() => { setCalMode('guided'); setRegression(null); setSavedMsg(''); }}>
                Guided Mode
              </button>
              <button className={`cal-tab${calMode === 'unguided' ? ' active' : ''}`}
                onClick={() => { setCalMode('unguided'); setGuidedResult(null); }}>
                Unguided Mode
              </button>
            </div>

            {/* ── UNGUIDED MODE ────────────────────────────────────────── */}
            {calMode === 'unguided' && (
              <>
                {/* Step 1 */}
                <div className="cal-step">
                  <div className="cal-step-title">Step 1: Data Collection</div>
                  <div className="cal-row">
                    <input className="input-field" placeholder="Unit value" type="number"
                      value={unitInput} onChange={e => setUnitInput(e.target.value)} />
                    <input className="input-field" placeholder="ADC raw" type="number"
                      value={adcInput} onChange={e => setAdcInput(e.target.value)} />
                    <button className="measure-btn" disabled={!rig || measuring != null}
                      onClick={() => measure('unguided', setAdcInput)}>
                      {measuring === 'unguided' ? 'Measuring…' : 'Measure'}
                    </button>
                    <button
                      onClick={() => { setUnitInput(''); setAdcInput(''); }}
                      title="Clear inputs"
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#9CA3AF', fontSize: 16, lineHeight: 1, padding: '0 2px' }}>
                      ⊗
                    </button>
                  </div>

                  {dataPoints.length > 0 && (
                    <div className="data-points-list">
                      <div className="dp-header">
                        <span>Unit value</span><span>ADC count</span><span />
                      </div>
                      {dataPoints.map((pt, i) => (
                        <div className="dp-row" key={i}>
                          <span>{pt.unit}</span>
                          <span title={pt.mv != null ? `${pt.mv} mV, from the rig` : 'Entered by hand'}>
                            {pt.adc}{pt.mv == null && <span style={{ color: 'var(--text-3)' }}> · manual</span>}
                          </span>
                          <button className="dp-del" onClick={() => removeDataPoint(i)}>✕</button>
                        </div>
                      ))}
                    </div>
                  )}

                  <button
                    onClick={addDataPoint}
                    disabled={unitInput === '' || adcInput === ''}
                    style={{
                      width: '100%', padding: '8px', marginTop: 8,
                      background: 'none', border: '1px solid var(--blue)',
                      borderRadius: 'var(--radius-sm)', color: 'var(--blue)',
                      fontSize: 13, fontWeight: 600, cursor: 'pointer',
                      opacity: (unitInput === '' || adcInput === '') ? 0.4 : 1,
                    }}>
                    + Add Data Point
                  </button>
                </div>

                {/* Step 2 */}
                <div className="cal-step">
                  <div className="cal-step-title">Step 2: Generate Formula</div>
                  <button className="cal-primary-btn" onClick={runRegression}
                    disabled={dataPoints.length < 2}>
                    Start Calibration
                  </button>
                  {dataPoints.length < 2 && (
                    <p style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: -4, marginBottom: 0 }}>
                      Add at least 2 data points first.
                    </p>
                  )}
                </div>

                {/* Step 3 */}
                <div className="cal-step">
                  <div className="cal-step-title">Step 3: Verify and Save Formula</div>
                  <button className="cal-primary-btn" onClick={runRegression}
                    disabled={!regression}>
                    Start Calibration
                  </button>

                  <input className="input-field"
                    placeholder="e.g., pH Level, Dissolved Oxygen, Temperature"
                    value={formulaLabel} onChange={e => setFormulaLabel(e.target.value)}
                    style={{ marginBottom: 8 }} />

                  <div className="generated-formula">
                    {regression
                      ? buildUnguidedFormula()
                      : <span style={{ color: 'var(--text-3)', fontFamily: 'inherit', fontSize: 12.5 }}>Generated Formula:</span>}
                  </div>

                  <div className="accuracy-row">
                    Accuracy (R²):{' '}
                    {regression ? <strong>{(regression.r2 * 100).toFixed(2)}%</strong> : '—'}
                  </div>

                  <button className="cal-primary-btn" onClick={saveUnguidedFormula}
                    disabled={!regression || !formulaLabel.trim() || busy || isReadOnlyTier}>
                    {busy ? 'Saving…' : 'Save ADC Formula'}
                  </button>

                  {savedMsg && (
                    <p style={{ fontSize: 12, color: 'var(--green-text)', marginTop: 4 }}>✓ {savedMsg}</p>
                  )}
                </div>
              </>
            )}

            {/* ── GUIDED MODE ──────────────────────────────────────────── */}
            {calMode === 'guided' && (
              <>
                {/* Sub-type selector */}
                <div style={{ display: 'flex', gap: 6, marginBottom: 16, flexWrap: 'wrap' }}>
                  {[
                    { key: '1-point', label: '1-Point Cal.' },
                    { key: '2-point', label: '2-Point Cal.' },
                    { key: 'preset',  label: 'Preset Formula' },
                    { key: 'custom',  label: 'Custom Expr.' },
                  ].map(({ key, label }) => (
                    <button key={key}
                      onClick={() => { setGuidedType(key); setGuidedResult(null); }}
                      style={{
                        padding: '5px 11px', fontSize: 12, fontWeight: 500,
                        borderRadius: 4, border: '1px solid var(--border)',
                        background: guidedType === key ? 'var(--blue)' : 'var(--bg)',
                        color: guidedType === key ? '#fff' : 'var(--text-2)',
                        cursor: 'pointer',
                      }}>
                      {label}
                    </button>
                  ))}
                </div>

                {/* 1-Point */}
                {guidedType === '1-point' && (
                  <div className="cal-step">
                    <div className="cal-step-title">Step 1: Single Reference Point</div>
                    <div className="cal-row">
                      <input className="input-field" placeholder="Known unit value" type="number"
                        value={g1Known} onChange={e => setG1Known(e.target.value)} />
                      <input className="input-field" placeholder="Raw ADC count" type="number"
                        value={g1Adc} onChange={e => setG1Adc(e.target.value)} />
                      <button className="measure-btn" disabled={!rig || measuring != null}
                        onClick={() => measure('g1', setG1Adc)}>
                        {measuring === 'g1' ? 'Measuring…' : 'Measure'}
                      </button>
                    </div>
                  </div>
                )}

                {/* 2-Point */}
                {guidedType === '2-point' && (
                  <div className="cal-step">
                    <div className="cal-step-title">Step 1: Low Reference Point</div>
                    <div className="cal-row">
                      <input className="input-field" placeholder="Known low value" type="number"
                        value={g2Low} onChange={e => setG2Low(e.target.value)} />
                      <input className="input-field" placeholder="Raw ADC (low)" type="number"
                        value={g2LowAdc} onChange={e => setG2LowAdc(e.target.value)} />
                      <button className="measure-btn" disabled={!rig || measuring != null}
                        onClick={() => measure('g2lo', setG2LowAdc)}>
                        {measuring === 'g2lo' ? 'Measuring…' : 'Measure'}
                      </button>
                    </div>
                    <div className="cal-step-title" style={{ marginTop: 12 }}>Step 2: High Reference Point</div>
                    <div className="cal-row">
                      <input className="input-field" placeholder="Known high value" type="number"
                        value={g2High} onChange={e => setG2High(e.target.value)} />
                      <input className="input-field" placeholder="Raw ADC (high)" type="number"
                        value={g2HighAdc} onChange={e => setG2HighAdc(e.target.value)} />
                      <button className="measure-btn" disabled={!rig || measuring != null}
                        onClick={() => measure('g2hi', setG2HighAdc)}>
                        {measuring === 'g2hi' ? 'Measuring…' : 'Measure'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Preset */}
                {guidedType === 'preset' && (
                  <div className="cal-step">
                    <div className="cal-step-title">Select Preset Formula</div>
                    <select className="input-field" value={guidedPreset}
                      onChange={e => setGuidedPreset(e.target.value)}
                      style={{ marginBottom: 8 }}>
                      {PRESETS.map(p => <option key={p.label}>{p.label}</option>)}
                    </select>
                    <div className="generated-formula">
                      {PRESETS.find(p => p.label === guidedPreset)?.formula}
                    </div>
                  </div>
                )}

                {/* Custom */}
                {guidedType === 'custom' && (
                  <div className="cal-step">
                    <div className="cal-step-title">Enter Custom Expression</div>
                    <textarea className="input-field" rows={3}
                      placeholder={'e.g.  x * 0.0021 - 0.38\n(use \'x\' as the raw ADC input variable)'}
                      value={customExpr} onChange={e => setCustomExpr(e.target.value)}
                      style={{ resize: 'vertical', fontFamily: 'var(--font-mono)', fontSize: 12 }} />
                  </div>
                )}

                {/* Generate + Save */}
                <div className="cal-step">
                  <div className="cal-step-title">Generate &amp; Save Formula</div>
                  <button className="cal-primary-btn" onClick={runGuided}>
                    Generate Formula
                  </button>

                  {guidedResult && (
                    <>
                      <div className="generated-formula">{guidedResult.formula}</div>
                      <input className="input-field"
                        placeholder="Formula label (e.g., Temperature)"
                        value={guidedLabel} onChange={e => setGuidedLabel(e.target.value)}
                        style={{ marginBottom: 8 }} />
                      <button className="cal-primary-btn" onClick={saveGuidedFormula}
                        disabled={!guidedLabel.trim() || busy || isReadOnlyTier}>
                        {busy ? 'Saving…' : 'Save ADC Formula'}
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          {/* ── RIGHT: Manage Formulas ────────────────────────────────── */}
          <div>
            {/* Channel Assignments card */}
            <div className="cal-card" style={{ marginBottom: 16 }}>
              <div className="manage-header">
                <span className="manage-title">Channel Assignments</span>
                <span style={{ fontSize: 11, color: 'var(--text-3)' }}>from formula bank below</span>
              </div>

              {allBoards.map(board => (
                <div className="board-section" key={board.key}>
                  <div className="board-section-title">
                    <span>{board.deviceName} · {board.name}</span>
                    <button
                      onClick={() => setBoardExpanded(p => ({ ...p, [board.key]: !p[board.key] }))}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 14, color: 'var(--text-2)' }}>
                      {boardExpanded[board.key] ? '▾' : '▸'}
                    </button>
                  </div>

                  {boardExpanded[board.key] && (
                    <>
                      {board.ports.map(port => (
                        <div className="channel-row" key={port.id}>
                          <span className="channel-id">Channel {port.id}</span>
                          <select
                            className="input-field"
                            style={{ width: 150, padding: '3px 7px', fontSize: 12 }}
                            value={port.formulaLabel ?? ''}
                            disabled={busy || isReadOnlyTier || typeof onAssignFormula !== 'function'}
                            onChange={e => assignChannel(board, port.id, e.target.value)}
                          >
                            <option value="">— Unassigned —</option>
                            {formulas.map(f => (
                              <option key={f.id} value={f.label}>{f.label}</option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              ))}
            </div>

            {/* Formulas table card */}
            <div className="cal-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span style={{ fontSize: 13.5, fontWeight: 700 }}>Manage Formulas</span>
                <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>{loaded === null ? "" : `${formulas.length} saved`}</span>
              </div>

              {loaded === null
                ? <p style={{ fontSize: 12.5, color: 'var(--text-3)' }}>Loading formulas…</p>
                : formulas.length === 0
                ? <p style={{ fontSize: 12.5, color: 'var(--text-3)' }}>No formulas saved yet.</p>
                : (
                  <table className="formula-table">
                    <thead>
                      <tr>
                        <th style={{ width: '32%' }}>Label</th>
                        <th>Formula</th>
                        <th style={{ width: 24 }} />
                      </tr>
                    </thead>
                    <tbody>
                      {formulas.map(f => (
                        <tr key={f.id}>
                          <td className="formula-label-cell">{f.label}</td>
                          <td className="formula-code">
                            {f.formula}
                            {f.calibration && (
                              <div className="formula-prov">{describeCalibration(f.calibration)}</div>
                            )}
                          </td>
                          <td>
                            <button className="dp-del" title="Delete"
                              disabled={busy || isReadOnlyTier}
                              onClick={() => removeFormula(f)}>
                              ✕
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </div>
          </div>

        </div>
      </div>
    </div>
  );
}
