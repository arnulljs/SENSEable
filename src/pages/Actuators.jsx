import { useState, useEffect } from 'react';
import { macSuffixOf, fetchSettings, isCloudTier } from '../api';
import {
  PWM_PRESETS, PWM_DEFAULT_FREQ, floorDisplay, maxDisplay, pwmLevel, currentLevel, levelFromReport, fmtPct, parseFreq,
} from '../lib/actuation';
import EditableName from '../components/EditableName';
import ActuationHistory from '../components/ActuationHistory';

// Stable identity for the empty case.
const EMPTY = [];

// ─── Actuator Control ────────────────────────────────────────────────────────
// The thesis models actuation as its own concern, distinct from sensing:
// "sensing functions and actuator functions will remain separate ... in both
// the user interface and the underlying application logic." So this is a
// dedicated control panel — a top-level tab — not a button buried in each
// sensor card. It mirrors the thesis's "control panel for actuator-enabled
// nodes," through which both Tier 2 Designers and Tier 3 Operators issue
// manual on/off commands and assign PWM duty-cycle values.
//
// Because PWM outputs are localized on the ESP32 mainboard (LEDC), actuators
// are grouped BY NODE here, parallel to how DeviceOverview groups sensors by
// module. `devices` arrives already tenant-scoped from App. Every control
// action calls `onCommandActuator`, which sends the command through the
// backend and applies the optimistic new state, so this page never owns device
// state; App remains the single data seam.

function ago(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Map the edge node's acknowledgment onto the app's existing status vocabulary
// so the badge colors stay consistent with the rest of the UI.
function ackClass(ack) {
  // Frozen ack lifecycle: started | completed | stopped | failed | error | success
  if (ack === 'success' || ack === 'completed' || ack === 'ok' || ack === 'executed') return 'Normal';
  if (ack === 'failed' || ack === 'error' || ack === 'rejected' || ack === 'expired') return 'Fault';
  return 'offline'; // pending / started / stopped / unknown (in-flight)
}

// Segmented-button style, matching Calibration's guided-type selector.
function seg(active, activeBg = 'var(--blue)', activeFg = '#fff') {
  return {
    padding: '5px 12px', fontSize: 12, fontWeight: 600,
    borderRadius: 4, border: '1px solid var(--border)',
    background: active ? activeBg : 'var(--bg)',
    color: active ? activeFg : 'var(--text-2)',
    cursor: 'pointer',
  };
}

// The staged form for an output, from what the output is doing now. PWM:
// frequency (a tested preset, or Custom) and OUTPUT LEVEL in percent at the
// load. A running PWM output keeps its reported frequency; otherwise 100 Hz
// (guide 4.3). The level starts at what the output delivers, inside the usable
// range for that frequency.
function draftFrom(a, delayUs, minOffUs) {
  const running = a.mode === 'pwm' && a.state === 1 && a.freq != null;
  const freq = running ? a.freq : PWM_DEFAULT_FREQ;
  const now = currentLevel(a, delayUs);
  let level = running && now != null && now > 0 ? now : (a.levelPct > 0 ? a.levelPct : 50);
  if (delayUs != null && minOffUs != null) level = pwmLevel(level, freq, delayUs, minOffUs) ?? level;
  return {
    mode: a.mode,
    freqChoice: PWM_PRESETS.includes(freq) ? String(freq) : 'custom',
    customFreq: String(freq),
    level: Math.round(level * 10) / 10,
    durSec: a.dur ? a.dur / 1000 : 0,
  };
}

function ActuatorCard({ device, actuator, onCommand, canEdit = false, onRename, delayUs = null, minOffUs = null }) {
  const a = actuator;
  const isOn = a.state === 1;

  // ── Staged settings, explicit send ────────────────────────────────────────
  //
  // Every control here used to publish immediately: clicking a mode, releasing
  // the slider, and EVERY KEYSTROKE in the auto-off box. Typing "15" issued
  // three separate commands (1, then 15, plus whatever leading zero the number
  // input produced), which is why the field showed "015" and why the command
  // rate limiter tripped during ordinary use.
  //
  // Worse than the noise: each intermediate value was a real actuation. Typing
  // "30" briefly commanded a 3-second window before the 30-second one. On a
  // dosing pump that is not a cosmetic problem.
  //
  // So the card now stages changes locally and sends ONCE, when the operator
  // says to. That matches how the hardware is actually used — set the duty and
  // the duration, THEN start the pump — and it makes the packet the operator
  // reviews the packet that gets sent.
  const [draft, setDraft] = useState(() => draftFrom(a, delayUs, minOffUs));
  const [note, setNote] = useState('');

  // Re-sync when the device reports something we didn't stage — an ack landing,
  // or another operator commanding the same output — or when the driver delay
  // arrives. Previous-prop pattern, so no effect and no cascading render.
  const committedKey = [a.mode, a.state, a.duty, a.dur, a.freq, a.levelPct, delayUs, minOffUs].join('|');
  const [prevCommitted, setPrevCommitted] = useState(committedKey);
  if (prevCommitted !== committedKey) {
    setPrevCommitted(committedKey);
    setDraft(draftFrom(a, delayUs, minOffUs));
    setNote('');
  }

  const [showCmd, setShowCmd] = useState(false);
  const [lastPacket, setLastPacket] = useState(null);

  // ── Cross-operator actuation lockout ───────────────────────────────────────
  // Start is locked while a command is still 'pending' — sent, with no answer
  // from the node yet — for at most LOCK_MS, so two operators can't fire
  // conflicting commands at one output in the same moment. Stop is never
  // locked: cutting an output must never be blocked.
  //
  // Only 'pending' counts. Once the node answers 'started' the command has
  // landed (a run with no auto-off never sends anything after 'started'), so
  // the lock ends there, and a late 'started' can never restart it. The window
  // runs from when the command was written (updatedAt: the click, for this
  // browser's own commands).
  //
  // On the cloud site the node's answer can take up to about a minute (the
  // bridge collects acks once a minute), so after the window Start unlocks and
  // the card says the command was sent and is awaiting confirmation.
  const LOCK_MS = Number(import.meta.env?.VITE_ACTUATOR_LOCK_MS ?? 10_000);
  const lockFrom = a.updatedAt;
  const pending = a.lastAck === 'pending';
  const age = Date.now() - lockFrom;
  const inFlight = pending && age < LOCK_MS;
  // Sent, no answer yet, Start unlocked. After 2 minutes the node is likely
  // offline; the 'pending' badge alone says so, without promising an answer.
  const awaiting = pending && !inFlight && age < 120_000;

  // ponytail: fixed-window lock, no server-side mutex. Two operators who click
  // within the same poll can both pass the guard; the last command the node
  // receives wins, which for an idempotent on/off/level output is harmless.
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (!inFlight) return;
    const t = setTimeout(() => forceTick((n) => n + 1), Math.max(0, LOCK_MS - (Date.now() - lockFrom)) + 50);
    return () => clearTimeout(t);
  }, [inFlight, lockFrom, LOCK_MS]);

  const isPwm = draft.mode === 'pwm';
  const freq = draft.freqChoice === 'custom' ? parseFreq(draft.customFreq) : Number(draft.freqChoice);
  const known = delayUs != null && minOffUs != null && freq != null;
  const floor = known ? floorDisplay(freq, delayUs) : null;
  const max = known ? maxDisplay(freq, minOffUs) : null;
  const ready = known && floor <= max;                     // PWM can be computed and sent
  const nowLevel = currentLevel(a, delayUs);
  const delivered = delayUs != null && a.mode === 'pwm' ? levelFromReport(a.duty, a.freq ?? 1000, delayUs) : null;
  const targetHeld = a.levelPct != null && nowLevel === a.levelPct;     // node runs exactly what was set

  // Levels outside the usable range are clamped to its limits, with a note
  // (cap spec 2026-12-03); 0 (off) and 100 (steady on) are kept. The server
  // applies the same clamp. Frequency and level are always sent together.
  function clamped(level, f) {
    const v = Math.round(Number(level) * 10) / 10 || 0;
    const out = f != null && delayUs != null && minOffUs != null ? pwmLevel(v, f, delayUs, minOffUs) : null;
    if (out == null) return { level: v, note: '' };
    if (out > v) return { level: out, note: `Min at ${f} Hz is ${out.toFixed(1)}%.` };
    if (out < v) return { level: out, note: `Max at ${f} Hz is ${out.toFixed(1)}%.` };
    return { level: out, note: '' };
  }
  function setFrequency(patch) {
    const next = { ...draft, ...patch };
    const f = next.freqChoice === 'custom' ? parseFreq(next.customFreq) : Number(next.freqChoice);
    const c = clamped(next.level, f);
    setNote(c.note);
    setDraft({ ...next, level: c.level });
  }
  function setLevel(v) {
    const c = clamped(v, freq);
    setNote(c.note);
    setDraft((d) => ({ ...d, level: c.level }));
  }

  // Is there anything staged that the device hasn't been told about?
  const dirty =
    draft.mode !== a.mode ||
    (isPwm && (freq !== a.freq || nowLevel == null || Math.abs(draft.level - nowLevel) >= 0.05)) ||
    Math.round(draft.durSec * 1000) !== a.dur;

  // UNITS: the wire protocol carries `dur` in MILLISECONDS — the firmware does
  // vTaskDelay(pdMS_TO_TICKS(dur)). The operator thinks in seconds ("run the
  // pump for 30 seconds"), so the conversion happens here at the UI boundary
  // and the frozen wire format is untouched.
  function send(state) {
    const stopping = state === 0;

    // In PWM mode the firmware does NOT read `state` — it derives on/off from
    // the duty alone (`actuator_active_state = duty_val > 0`). So a stop that
    // carried the staged duty would set that duty and drive the output straight
    // back on, which is exactly what happened: the UI showed OFF optimistically,
    // the ack came back "started", and the toggle flipped again.
    //
    // A stop therefore sends duty 0. It also sends dur 0, because an auto-off
    // window on a command whose whole purpose is to stop is meaningless — and
    // arming a timer here is how the earlier dur=1 workaround accidentally
    // became the only way to turn something off.
    // Resolves to the envelope the server published (null if not sent); that
    // is what "View command" shows, so it always matches the wire.
    //
    // PWM sends the output LEVEL (percent at the load) and ALWAYS the frequency:
    // the server corrects the duty for that frequency, and the node resets to
    // 1000 Hz on reboot, so nothing may rely on a remembered one. A stop is
    // level 0 at whatever frequency is valid (no switching, so no correction).
    setLastPacket(null);
    const stopFreq = freq ?? a.freq ?? PWM_DEFAULT_FREQ;
    Promise.resolve(onCommand(device.id, a.id, {
      mode: draft.mode,
      state,
      level: isPwm ? (stopping ? 0 : clamped(draft.level, freq).level) : undefined,
      freq: isPwm ? (stopping ? stopFreq : freq) : undefined,
      dur: stopping ? 0 : Math.round(Math.max(0, Number(draft.durSec) || 0) * 1000),
    })).then((envelope) => { if (envelope) setLastPacket(envelope); });
  }

  return (
    <div className="cal-card" style={{ padding: 16 }}>
      {/* Header: name + live state + ack */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span className={`status-dot ${isOn ? 'online' : 'offline'}`} />
        <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-1)' }}>
          <EditableName
            value={a.name}
            canEdit={canEdit && typeof onRename === 'function'}
            onRename={(name) => onRename(device.id, a.id, name)}
            title="Rename actuator"
          />
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 600, color: isOn ? 'var(--green-text)' : 'var(--text-3)' }}>
          {isOn ? (a.mode === 'pwm' ? `ON · ${fmtPct(nowLevel)}%${a.freq ? ` · ${a.freq} Hz` : ''}` : 'ON') : 'OFF'}
        </span>
      </div>

      {/* Output port (wire target) + hardware meta */}
      <div className="channel-id" style={{ marginBottom: isOn && a.mode === 'pwm' && delivered != null ? 4 : 12 }}>
        {a.port} · {a.id} · GPIO {a.gpio}
      </div>

      {/* What the load actually gets. The node takes whole counts (steps of
          0.39 points), so the delivered level can differ slightly from the
          target; when the node runs something other than the last setting
          (e.g. a restart reset it to 1000 Hz), only the real level is shown. */}
      {isOn && a.mode === 'pwm' && delivered != null && (
        <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginBottom: 12, textAlign: 'center' }}
             title={`The node reports duty ${a.duty}/255 at ${a.freq ?? 1000} Hz`}>
          {targetHeld
            ? `Target ${fmtPct(a.levelPct)}% · delivers ${fmtPct(delivered)}% at the load`
            : `Delivering ${fmtPct(delivered)}% at the load (not the last setting)`}
        </div>
      )}

      {/* Mode: PWM vs Binary — staged, not sent */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <span style={{ fontSize: 12, color: 'var(--text-2)', width: 48 }}>Mode</span>
        <button style={seg(isPwm)} onClick={() => setDraft(d => ({ ...d, mode: 'pwm' }))}>PWM</button>
        <button style={seg(!isPwm)} onClick={() => setDraft(d => ({ ...d, mode: 'bin' }))}>Binary</button>
      </div>

      {/* PWM: frequency first (it sets the reachable range), then the output
          level in percent at the load. Hidden in binary mode (guide 4.7). */}
      {isPwm && (delayUs == null || minOffUs == null) && (
        <div style={{ fontSize: 12, color: 'var(--text-3)', marginBottom: 10 }}>Loading output ranges…</div>
      )}
      {isPwm && delayUs != null && minOffUs != null && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <label htmlFor={`freq-${device.id}-${a.id}`} style={{ fontSize: 12, color: 'var(--text-2)', width: 48 }}>Freq</label>
            <select
              id={`freq-${device.id}-${a.id}`} className="input-field" value={draft.freqChoice}
              onChange={e => setFrequency({ freqChoice: e.target.value })}
              style={{ padding: '4px 8px', fontSize: 12 }}
            >
              {PWM_PRESETS.map(f => <option key={f} value={String(f)}>{f} Hz</option>)}
              <option value="custom">Custom…</option>
            </select>
            {draft.freqChoice === 'custom' && (
              <input
                className="input-field" type="number" min={10} max={1000} step={1} aria-label="Custom frequency in Hz"
                value={draft.customFreq}
                onChange={e => setFrequency({ customFreq: e.target.value })}
                style={{ width: 80, padding: '4px 8px', fontSize: 12 }}
              />
            )}
          </div>
          <div style={{ fontSize: 11.5, color: freq == null || !ready ? 'var(--red-text, #B91C1C)' : 'var(--text-3)', margin: '0 0 10px 56px' }}>
            {freq == null
              ? 'Frequency must be a whole number between 10 and 1000 Hz'
              : !ready
                ? `PWM is not usable at ${freq} Hz with the current driver settings`
                : `min ${floor.toFixed(1)}% · max ${max.toFixed(1)}%${a.freq != null && a.freq !== freq ? ` · node now at ${a.freq} Hz` : ''}`}
          </div>

          {ready && (
            <div style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'var(--text-2)', marginBottom: 4 }}>
                <label htmlFor={`lvl-${device.id}-${a.id}`}>Output level</label>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    className="input-field" type="number" min={0} max={100} step={0.1} aria-label="Output level in percent"
                    value={draft.level}
                    onChange={e => setDraft(d => ({ ...d, level: e.target.value }))}
                    onBlur={e => setLevel(e.target.value)}
                    style={{ width: 70, padding: '2px 6px', fontSize: 12, fontFamily: 'var(--font-mono)', textAlign: 'right' }}
                  />
                  <strong style={{ color: 'var(--blue)' }}>%</strong>
                </span>
              </div>
              <input
                id={`lvl-${device.id}-${a.id}`} type="range" min={floor} max={max} step={0.1}
                value={Math.min(max, Number(draft.level) || floor)}
                onChange={e => setLevel(e.target.value)}
                style={{ width: '100%', accentColor: 'var(--blue)', cursor: 'pointer' }}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-3)' }}>
                <span>min {floor.toFixed(1)} %</span><span>max {max.toFixed(1)} %</span>
              </div>
              {note && <div style={{ fontSize: 11.5, color: 'var(--amber-text, #92400E)', marginTop: 4 }}>{note}</div>}
              <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 6, lineHeight: 1.45 }}>
                Output level is the power delivered to the load. The platform adjusts the signal sent to the
                node to compensate for the driver module&rsquo;s switching delay. Type 0 for off or 100 for
                steady on.
              </div>
            </div>
          )}
        </>
      )}

      {/* Auto-off window, in seconds. 0 = hold until the next command. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 12, color: 'var(--text-2)', width: 48 }}>Auto-off</span>
        <input
          className="input-field" type="number" min={0} step={0.1}
          value={draft.durSec}
          onChange={e => setDraft(d => ({ ...d, durSec: e.target.value }))}
          onBlur={e => setDraft(d => ({ ...d, durSec: Math.max(0, Number(e.target.value) || 0) }))}
          style={{ width: 90, padding: '4px 8px', fontSize: 12 }}
        />
        <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>sec (0 = hold)</span>
      </div>

      {/* Send. Two explicit verbs rather than a toggle, so the operator states
          intent — "start with these settings" or "stop" — instead of flipping
          a switch whose meaning depends on current state. Stop is always
          enabled and never staged: turning something OFF must never be blocked
          by unsaved edits. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <button
          style={{
            ...seg(true, 'var(--green)', '#fff'), flex: 1, padding: '7px 0', fontWeight: 700,
            ...(inFlight || (isPwm && !ready) ? { opacity: 0.5, cursor: 'not-allowed' } : {}),
          }}
          disabled={inFlight || (isPwm && !ready)}
          onClick={() => send(1)}
          title={inFlight ? 'Sent — waiting for the node to confirm' : undefined}
        >
          {inFlight ? 'Sending…' : (isOn ? 'Apply / Restart' : 'Start')}
        </button>
        <button
          style={{ ...seg(!isOn, 'var(--gray)', '#fff'), flex: 1, padding: '7px 0', fontWeight: 700 }}
          onClick={() => send(0)}
        >
          Stop
        </button>
      </div>

      {dirty && !inFlight && !awaiting && (
        <div style={{ fontSize: 11, color: 'var(--amber-text, #92400E)', marginBottom: 8 }}>
          Unsent changes — press Start to apply.
        </div>
      )}

      {inFlight && (
        <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 8 }}>
          Sent — waiting for the node to confirm.
        </div>
      )}
      {awaiting && (
        <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 8 }}>
          {isCloudTier
            ? 'Sent. Waiting for the node\u2019s confirmation \u2014 on the cloud site this can take up to a minute.'
            : 'Sent. Waiting for the node\u2019s confirmation.'}
        </div>
      )}

      {/* Failure reason from the node's ACK (e.g. a frequency that the hardware
          can't produce). Shown right on the output, not only in Notifications. */}
      {a.lastAckMsg && ackClass(a.lastAck) === 'Fault' && (
        <div style={{ fontSize: 11, color: 'var(--red-text, #B91C1C)', marginBottom: 8 }}>
          {a.lastAckMsg}
        </div>
      )}

      {/* Ack + last-updated + command inspector */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, borderTop: '1px solid var(--border-light)', paddingTop: 10 }}>
        <span className={`status-badge ${ackClass(a.lastAck)}`}
              title={a.lastAck === 'expired'
                ? 'The node received this command more than 5 minutes after it was sent and ignored it on purpose.'
                : undefined}>
          {a.lastAck === 'expired' ? 'expired — try again' : a.lastAck}
        </span>
        <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{ago(a.updatedAt)}</span>
        <button
          onClick={() => setShowCmd(s => !s)}
          style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', fontSize: 11.5, fontWeight: 600, color: 'var(--blue)' }}
        >
          {showCmd ? 'Hide command' : 'View command'}
        </button>
      </div>

      {showCmd && (
        <pre style={{
          marginTop: 8, marginBottom: 0, padding: 10, background: '#0F172A', color: '#E2E8F0',
          borderRadius: 'var(--radius-sm)', fontFamily: 'var(--font-mono)', fontSize: 11,
          lineHeight: 1.5, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        }}>
          {lastPacket
            ? JSON.stringify(lastPacket, null, 2)
            : '// After Start or Stop, the exact command the server published appears here.'}
        </pre>
      )}
    </div>
  );
}

export default function Actuators({ devices: devicesProp, onCommandActuator, canEdit = false, onRenameActuator, orgName }) {
  const [tab, setTab] = useState('control');
  // The driver delay for the PWM correction (settings table). Until it loads,
  // PWM controls show "Loading" and Start stays disabled for PWM.
  const [delayUs, setDelayUs] = useState(null);
  const [minOffUs, setMinOffUs] = useState(null);
  const [settingsErr, setSettingsErr] = useState('');
  useEffect(() => {
    let alive = true;
    fetchSettings()
      .then((s) => {
        if (!alive) return;
        setDelayUs(s?.driverDelayUs ?? null);
        setMinOffUs(s?.minOffUs ?? null);
        setSettingsErr(s?.driverDelayUs == null ? 'The PWM driver delay is not set on the server.'
          : s?.minOffUs == null ? 'The PWM minimum off-time is not set on the server.' : '');
      })
      .catch((e) => { if (alive) setSettingsErr(`Could not load PWM settings (${e.message}). PWM commands are unavailable until this loads.`); });
    return () => { alive = false; };
  }, []);
  // No handler (rendered outside App) → controls do nothing rather than
  // pretending to send.
  const devices = devicesProp ?? EMPTY;
  const command = typeof onCommandActuator === 'function'
    ? onCommandActuator
    : () => Promise.resolve(null);

  const totalActuators = devices.reduce((n, d) => n + (d.actuators?.length || 0), 0);

  return (
    <div>
      <div className="page-header">
        <h1 className="page-title">Actuator Control</h1>
        <div className="tabs">
          <button className={`tab-btn${tab === 'control' ? ' active' : ''}`} onClick={() => setTab('control')}>
            Control
          </button>
          <button className={`tab-btn${tab === 'history' ? ' active' : ''}`} onClick={() => setTab('history')}>
            History
          </button>
        </div>
      </div>

      {tab === 'history' ? (
        <div className="page-body">
          <ActuationHistory devices={devices} orgName={orgName} />
        </div>
      ) : (
      <div className="page-body">
        <p style={{ fontSize: 13, color: 'var(--text-2)', margin: '0 0 20px', maxWidth: 680 }}>
          Manual control for actuator-enabled nodes. Each output runs as a plain
          on/off (<strong>Binary</strong>) load or a variable <strong>PWM</strong> output,
          set as a percentage of power at the load. Commands are addressed per node — actuators are
          wired to the ESP32 mainboard, independent of the I²C sensing modules.
        </p>
        {settingsErr && <div className="auth-error" style={{ margin: '0 0 16px' }}>{settingsErr}</div>}

        {devices.length === 0 ? (
          <div className="cal-card" style={{ textAlign: 'center', padding: 32, color: 'var(--text-3)', fontSize: 13 }}>
            No devices registered for this organization yet.
          </div>
        ) : (
          devices.map(device => (
            <div key={device.id} style={{ marginBottom: 22 }}>
              {/* Node header */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                <span className={`status-dot ${device.status}`} />
                <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-1)' }}>{device.name}</span>
                <span style={{ fontSize: 11.5, color: 'var(--text-3)' }}>
                  {device.nodeId}
                  {macSuffixOf(device.nodeId) && (
                    // The id encodes the ESP32's MAC, so show the bytes it came
                    // from. Two nodes named NODE-A1B2C3 and NODE-A1B2D7 differ by
                    // one character in the id but are obviously distinct boards
                    // once the MAC is visible — which matters when an operator is
                    // standing in front of a rack deciding which one to unplug.
                    <> · MAC …{macSuffixOf(device.nodeId)}</>
                  )}
                  {' · '}{device.commMode}
                  {device.rssi ? ` · ${device.rssi} dBm` : ''}
                </span>
                <span style={{ marginLeft: 'auto', fontSize: 11.5, color: 'var(--text-3)' }}>
                  {(device.actuators?.length || 0)} output{(device.actuators?.length || 0) === 1 ? '' : 's'}
                </span>
              </div>

              {(device.actuators?.length || 0) === 0 ? (
                <div className="device-offline-msg">
                  <span className={`status-dot ${device.status}`} />
                  Node is {device.status}. No actuators configured.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 14 }}>
                  {device.actuators.map(act => (
                    <ActuatorCard key={act.id} device={device} actuator={act} onCommand={command} canEdit={canEdit} onRename={onRenameActuator} delayUs={delayUs} minOffUs={minOffUs} />
                  ))}
                </div>
              )}
            </div>
          ))
        )}

        {totalActuators > 0 && (
          <p style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 4 }}>
            {totalActuators} actuator output{totalActuators === 1 ? '' : 's'} across {devices.length} node{devices.length === 1 ? '' : 's'}.
            Commands publish through the backend (POST /commands); the ack lifecycle flips each badge as it arrives.
          </p>
        )}
      </div>
      )}
    </div>
  );
}
