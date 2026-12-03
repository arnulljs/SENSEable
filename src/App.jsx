import { useState, useMemo, useEffect, useCallback } from 'react';
import Sidebar from './components/Sidebar';
import ConnectionBanner from './components/ConnectionBanner';
import ErrorBoundary from './components/ErrorBoundary';
import { codeDrivesStatus } from './lib/windowStats';
import DeviceOverview from './pages/DeviceOverview';
import SensorDetail from './pages/SensorDetail';
import Notifications from './pages/Notifications';
import Calibration from './pages/Calibration';
import Actuators from './pages/Actuators';
import Team from './pages/Team';
import Guide from './pages/Guide';
import LoginPage from './pages/LoginPage';
import CreateAccountPage from './pages/CreateAccountPage';
import SetPasswordPage from './pages/SetPasswordPage';
import { useAuth } from './context/AuthContext';
import { connectRealtime } from './realtime';
import { computeSensorStatus } from './lib/sensorStatus';
import {
  fetchDevices, actuate, setTenant, setActor,
  renameDevice as apiRenameDevice,
  updatePortConfig as apiUpdatePortConfig,
  renameModule as apiRenameModule,
  renameActuator as apiRenameActuator,
  removeDevice as apiRemoveDevice,
  removeModule as apiRemoveModule,
  removePort as apiRemovePort,
  setPortEnabled as apiSetPortEnabled,
  setTlmInterval as apiSetTlmInterval,
  assignPortFormula as apiAssignPortFormula,
  isReadOnlyTier,
  fetchHealth,
  reportHealth,
  fetchNotifications,
  markNotificationRead as apiMarkNotificationRead,
  markAllNotificationsRead as apiMarkAllNotificationsRead,
  updateNotifications as apiUpdateNotifications,
} from './api';
import './App.css';

// How often to pull fresh readings from the backend. 0 = fetch once on load
// and never poll.
const POLL_MS = 3000;
// Notifications change far less often than telemetry and are not pushed over
// the socket, so they get their own slower poll rather than riding the 3s one.
const NOTIF_POLL_MS = 15000;
// Health is cheap and it is what drives the failover banner, so it is polled
// faster than notifications but slower than telemetry.
const HEALTH_POLL_MS = 10000;

// Merge live backend telemetry into App's device state WITHOUT clobbering
// sensor CONFIG. Division of ownership:
//   backend owns → live value, history, node status/commMode/uptime/rssi/heap,
//                   and the actuator cmd/ack lifecycle (last_ack, state, duty)
//   frontend owns → label, unit, ranges, safe band (via Edit Sensor)
//
// Status is always RECOMPUTED from the merged value against the *local*
// thresholds, so an Edit Sensor change reflects immediately and is never
// overwritten by the next poll.
function mergeTelemetry(localDevices, backendDevices) {
  const localById = new Map(localDevices.map(d => [d.id, d]));

  return backendDevices.map(bd => {
    const ld = localById.get(bd.id);

    // Brand-new device the backend reported but we've never seen. NOTE the
    // `actuators: []` default — Actuators.jsx does an unguarded
    // `d.actuators.map(...)`, so a device without the field crashes the
    // Control page. The backend never sends one.
    if (!ld) return { ...bd, actuators: bd.actuators ?? [] };

    return {
      ...ld,                       // keep local config/name AND local actuators
      status: bd.status,           // live node status from backend
      commMode: bd.commMode,
      uptime: bd.uptime,
      rssi: bd.rssi,
      freeHeap: bd.freeHeap,
      // PRESENCE IS BACKEND-OWNED. Only the server knows when hardware last
      // reported, so these must be copied on every poll. Leaving them to the
      // `...ld` spread froze them at whatever the first page load returned —
      // which is why a node publishing right now still read "last seen 22h ago".
      lastSeen: bd.lastSeen ?? null,
      hwConfig: bd.hwConfig ?? null,  // backend-owned, read-only
      tlmIntervalMs: bd.tlmIntervalMs ?? null,  // node-reported (disco), read-only
      active: bd.active,
      configured: bd.configured,
      // Actuators: the backend now owns the cmd/ack lifecycle (last_ack, state,
      // duty), so merge its state over local by id. If the backend returned none
      // (e.g. it's offline), keep whatever we had locally so the page still works.
      actuators: (bd.actuators && bd.actuators.length)
        ? bd.actuators.map(ba => {
            const la = (ld.actuators || []).find(a => a.id === ba.id);
            return la ? { ...la, ...ba } : ba;
          })
        : (ld.actuators ?? []),
      modules: bd.modules.map(bm => {
        const lm = ld.modules.find(m => m.id === bm.id);
        if (!lm) return bm;        // newly discovered board
        return {
          ...lm,
          // Board presence + its own status rollup are backend-derived too.
          lastSeen: bm.lastSeen ?? null,
          active: bm.active,
          status: bm.status,
          configured: bm.configured,
          ports: bm.ports.map(bp => {
            const lp = lm.ports.find(p => p.id === bp.id);
            if (!lp) return bp;    // newly discovered port
            const value = bp.value;

            // Status is a JOINT decision and the split matters:
            //
            //   Backend-only  Disabled (operator switched the channel off) and
            //                 Offline (nothing reported inside STALE_MS). The
            //                 browser cannot derive either — it has no clock
            //                 against last_seen and no enabled flag of its own.
            //
            //   Client-side   Normal / Warning / Fault, because those depend on
            //                 the safe band, which the operator may have edited
            //                 locally and not yet saved.
            //
            // Recomputing unconditionally (the old behaviour) discarded the two
            // verdicts only the server can make, so a dead or disabled channel
            // kept showing a cheerful colour derived from its last known value.
            // A status set by the node's own code (2 saturated, 3 read failed)
            // is server-only too: the value alone can't show it.
            const status = (bp.status === 'Disabled' || bp.status === 'Offline' || codeDrivesStatus(bp.code))
              ? bp.status
              : computeSensorStatus(value, lp.rangeMin, lp.rangeMax, lp.safeMin, lp.safeMax);

            const history = (bp.history || []).map(h => ({
              ...h,
              status: codeDrivesStatus(h.code) ? h.status : computeSensorStatus(
                h.value, lp.rangeMin, lp.rangeMax, lp.safeMin, lp.safeMax
              ),
            }));
            return {
              ...lp,
              value, status, history,
              lastSeen: bp.lastSeen ?? null,
              active: bp.active,
              enabled: bp.enabled,
              code: bp.code ?? null,
              disabledReason: bp.disabledReason ?? null,
              // Server-owned, like `enabled`: without it a formula assigned
              // after the first load never reached the power button, which
              // stayed locked on "assign a calibration formula" until a reload.
              formulaLabel: bp.formulaLabel ?? null,
              configured: bp.configured,
              activeFlag: bp.activeFlag,
              connState: bp.connState ?? null,
              masked: !!bp.masked,
            };
          }),
        };
      }),
    };
  });
}

// Shown whenever there's no signed-in user. Its own tiny bit of local
// state just toggles between the two auth screens — nothing here needs
// to live in AuthContext since neither screen is "navigable to" once
// signed in.
function AuthGate() {
  const [mode, setMode] = useState('login'); // 'login' | 'signup'
  return mode === 'login'
    ? <LoginPage onSwitchToSignup={() => setMode('signup')} />
    : <CreateAccountPage onSwitchToLogin={() => setMode('login')} />;
}

export default function App() {
  const { currentUser, currentOrg, isDesigner, passwordSetup } = useAuth();

  // "Issued by" for the actuation history on the edge (the cloud reads it from
  // the verified session instead). Set during render, before any child effect
  // can send a command, and cleared on sign-out.
  setActor(currentUser ? { name: currentUser.fullName, role: currentUser.roleId } : null);

  // Top-level navigation
  const [currentPage, setCurrentPage] = useState('home'); // 'home' | 'notifications' | 'calibration' | 'control' | 'team' | 'guide'

  // The device list lives here as App-level state so Edit Sensor edits persist and
  // propagate to every page that reads them for the rest of the session.
  // `orgDevices` below is just a tenant-scoped *view* over this state; the
  // edit itself always happens against the full list so it isn't lost when
  // switching pages/users.
  const [allDevicesState, setAllDevicesState] = useState([]);

  // ── Live backend telemetry ────────────────────────────────────────────
  // Fetches every tenant's devices (each carries tenantId); `orgDevices`
  // below still does the per-org scoping, so nothing here knows about auth.
  // Backend unreachable → fetch throws → we keep the state we had.
  const tenantSlug = currentOrg?.slug ?? null;

  useEffect(() => {
    let alive = true;
    let pollId = null;

    // Declare the tenant BEFORE the first fetch. The cloud tier fails closed:
    // an unscoped read is a 400, not an empty list, so a request that races
    // ahead of this call is simply lost.
    setTenant(tenantSlug);
    if (!tenantSlug) return () => { alive = false; };

    // Socket frames and REST responses carry the identical projectDevices()
    // shape, so both land here and the merge doesn't care which arrived.
    const apply = (backend) => {
      if (!alive) return;
      // Functional update: always merge against the freshest local state,
      // including an Edit Sensor change the user made mid-poll.
      setAllDevicesState(prev => mergeTelemetry(prev, backend));
    };

    async function pull() {
      try { apply(await fetchDevices()); }
      catch { /* Backend offline — leave current state untouched. */ }
    }

    // First paint comes from REST regardless: it renders immediately rather
    // than waiting on a socket handshake, and it's the path that still works
    // against the read-only cloud tier.
    pull();

    const startPolling = () => {
      if (pollId != null || !POLL_MS) return;
      pollId = setInterval(pull, POLL_MS);
    };
    const stopPolling = () => {
      if (pollId == null) return;
      clearInterval(pollId);
      pollId = null;
    };

    startPolling();

    // While the socket is live, polling is redundant — the server pushes on
    // every change. The moment it drops, polling resumes, so a socket failure
    // costs latency and nothing else.
    const disconnect = connectRealtime(
      tenantSlug,
      apply,
      (isFallback) => {
        if (!alive) return;
        if (isFallback) startPolling();
        else stopPolling();
      },
    );

    return () => { alive = false; stopPolling(); disconnect(); };
  }, [tenantSlug]);

  // When set, shows the Sensor Detail view within the home context. Stored
  // as IDs (not object references) so the detail view always re-derives the
  // live device/module/port from `orgDevices` below — editing a sensor
  // updates `allDevicesState`, and the open detail page picks up the new
  // values automatically instead of holding onto a stale snapshot taken at
  // selection time.
  const [selectedSensor, setSelectedSensor] = useState(null); // { deviceId, moduleId, portId }

  // ── Tenant scoping ────────────────────────────────────────────────────
  // Both tiers scope /devices to the declared tenant; this filter is a second
  // guard so a response that raced a tenant switch can't paint the old org.
  const orgDevices = useMemo(
    () => (tenantSlug ? allDevicesState.filter(d => d.tenantId === tenantSlug) : []),
    [allDevicesState, tenantSlug]
  );
  // Notifications come from the backend, which raises them when a port crosses
  // its safe_min/safe_max.
  //
  // Filtered on the SLUG, matching orgDevices above: read.js returns
  // tenantId as tenants.slug, not the AuthContext org id. Those happen to be
  // equal for the two seeded orgs, which is why the old id comparison appeared
  // to work — but an org created through the UI gets a generated id and would
  // have silently shown zero notifications.
  const [allNotificationsState, setAllNotificationsState] = useState([]);

  const pullNotifications = useCallback(async () => {
    try {
      const list = await fetchNotifications();
      if (Array.isArray(list)) setAllNotificationsState(list);
    } catch {
      // Backend unreachable — keep whatever we last had rather than blanking
      // the page, which would read as "no alerts" and is the wrong thing to
      // tell an operator.
    }
  }, []);

  useEffect(() => {
    if (!tenantSlug) return;
    pullNotifications();
    const id = setInterval(pullNotifications, NOTIF_POLL_MS);
    return () => clearInterval(id);
  }, [tenantSlug, pullNotifications]);

  // Health poll. This is the ONLY place the dashboard learns that the hardware
  // has failed over to the local broker: the telemetry itself looks identical
  // either way, because both paths run the same ingest pipeline. A failed poll
  // is not swallowed silently — api.js flips the connection state to
  // 'unreachable' on a transport error, which is what the banner renders.
  useEffect(() => {
    let alive = true;
    const poll = () => {
      fetchHealth()
        .then((h) => { if (alive) reportHealth(h); })
        .catch(() => { /* api.js already recorded the outage */ });
    };
    poll();
    const id = setInterval(poll, HEALTH_POLL_MS);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const orgNotifications = useMemo(
    () => (tenantSlug ? allNotificationsState.filter(n => n.tenantId === tenantSlug) : []),
    [allNotificationsState, tenantSlug]
  );

  // Server-first: a notification that looked read but wasn't would come back on
  // the next poll, which is more confusing than a brief delay.
  async function markNotificationReadEntry(id) {
    if (isReadOnlyTier) return;
    setAllNotificationsState(prev => prev.map(n => (n.id === id ? { ...n, read: true } : n)));
    try { await apiMarkNotificationRead(id); }
    catch { pullNotifications(); }          // reconcile against the server
  }

  async function markAllNotificationsReadEntry() {
    if (isReadOnlyTier) return;
    setAllNotificationsState(prev => prev.map(n => ({ ...n, read: true })));
    try { await apiMarkAllNotificationsRead(); }
    catch { pullNotifications(); }
  }

  // Selected notifications: mark read or delete. Same reconcile-on-failure rule.
  async function updateNotificationsEntry(ids, action) {
    if (isReadOnlyTier || !ids.length) return;
    const set = new Set(ids);
    setAllNotificationsState(prev => (action === 'delete'
      ? prev.filter(n => !set.has(n.id))
      : prev.map(n => (set.has(n.id) ? { ...n, read: true } : n))));
    try { await apiUpdateNotifications(ids, action); }
    catch { pullNotifications(); }
  }

  // Derived, not state. A useState initializer runs ONCE, so the badge was
  // frozen at whatever the count happened to be on first render: new alerts
  // arriving from the backend never incremented it, and marking one read never
  // decremented it. Deriving from the org-scoped list keeps it correct on every
  // change, and switching accounts recomputes it for free.
  const unreadCount = useMemo(
    () => orgNotifications.filter(n => !n.read).length,
    [orgNotifications]
  );

  function handleNavigate(page) {
    setCurrentPage(page);
    setSelectedSensor(null); // clear sensor detail when switching pages
  }

  function handleSelectSensor(device, module, port) {
    setCurrentPage('home');
    setSelectedSensor({ deviceId: device.id, moduleId: module.id, portId: port.id });
  }

  function handleBackFromDetail() {
    setSelectedSensor(null);
  }

  // Immutably patches one port's metadata (label/unit/range/safe range/etc.)
  // wherever it lives in the devices→modules→ports tree. Used by Edit Sensor.
  // Status is never just copied through — it's always recomputed from the
  // resulting value + thresholds, so lowering safeMax/rangeMax (or raising
  // safeMin/rangeMin) below/above the current reading immediately flips the
  // badge instead of leaving it pointing at whatever it was set to before.
  // Saved to the database, so the edit survives a reload or sign-out. Applied
  // locally first; if the save fails the old values come back and the error is
  // rethrown for the Edit Sensor form to show.
  async function updatePort(deviceId, moduleId, portId, updates) {
    assertWritable('Editing a sensor');
    const old = allDevicesState.find(d => d.id === deviceId)
      ?.modules.find(m => m.id === moduleId)?.ports.find(p => p.id === portId);
    patchPort(deviceId, moduleId, portId, updates);
    try {
      await apiUpdatePortConfig(deviceId, moduleId, portId, updates);
    } catch (e) {
      if (old) {
        const { label, unit, rangeMin, rangeMax, safeMin, safeMax } = old;
        patchPort(deviceId, moduleId, portId, { label, unit, rangeMin, rangeMax, safeMin, safeMax });
      }
      throw e;
    }
  }

  function patchPort(deviceId, moduleId, portId, updates) {
    setAllDevicesState(prev => prev.map(d => {
      if (d.id !== deviceId) return d;
      return {
        ...d,
        modules: d.modules.map(m => {
          if (m.id !== moduleId) return m;
          return {
            ...m,
            ports: m.ports.map(p => {
              if (p.id !== portId) return p;
              const merged = { ...p, ...updates };
              const status = computeSensorStatus(
                merged.value, merged.rangeMin, merged.rangeMax, merged.safeMin, merged.safeMax
              );
              // Data History rows carry their own recorded value, but their
              // status badge should reflect the *current* thresholds too —
              // otherwise the history table would show stale Normal badges
              // for readings that are now flagged Warning/Fault under the
              // newly edited range, contradicting the just-changed config.
              const history = merged.history.map(h => ({
                ...h,
                status: computeSensorStatus(
                  h.value, merged.rangeMin, merged.rangeMax, merged.safeMin, merged.safeMax
                ),
              }));
              return { ...merged, status, history };
            }),
          };
        }),
      };
    }));
  }

  // ── Renames (device / expansion board / actuator) ─────────────────────
  // Optimistically patch the shared devices state so the new name shows
  // instantly everywhere it's referenced, then persist to the backend (which
  // writes it to Postgres). If the write fails, revert to the old name and
  // rethrow so EditableName snaps its draft back too. Because merge keeps
  // local device/module names between polls and a page reload re-seeds names
  // straight from the DB, the rename is durable across sessions.
  async function renameDeviceName(deviceId, name) {
    assertWritable('Renaming a device');
    const old = allDevicesState.find(d => d.id === deviceId)?.name;
    setAllDevicesState(prev => prev.map(d => (d.id === deviceId ? { ...d, name } : d)));
    try {
      await apiRenameDevice(deviceId, name);
    } catch (e) {
      setAllDevicesState(prev => prev.map(d => (d.id === deviceId ? { ...d, name: old } : d)));
      throw e;
    }
  }

  async function renameModuleName(deviceId, moduleId, name) {
    assertWritable('Renaming a board');
    const old = allDevicesState.find(d => d.id === deviceId)
      ?.modules.find(m => m.id === moduleId)?.name;
    const patch = (nm) => (d) => (d.id !== deviceId ? d : {
      ...d, modules: d.modules.map(m => (m.id === moduleId ? { ...m, name: nm } : m)),
    });
    setAllDevicesState(prev => prev.map(patch(name)));
    try {
      await apiRenameModule(deviceId, moduleId, name);
    } catch (e) {
      setAllDevicesState(prev => prev.map(patch(old)));
      throw e;
    }
  }

  async function renameActuatorName(deviceId, actuatorId, name) {
    assertWritable('Renaming an actuator');
    const old = allDevicesState.find(d => d.id === deviceId)
      ?.actuators?.find(a => a.id === actuatorId)?.name;
    const patch = (nm) => (d) => (d.id !== deviceId ? d : {
      ...d, actuators: (d.actuators || []).map(a => (a.id === actuatorId ? { ...a, name: nm } : a)),
    });
    setAllDevicesState(prev => prev.map(patch(name)));
    try {
      await apiRenameActuator(deviceId, actuatorId, name);
    } catch (e) {
      setAllDevicesState(prev => prev.map(patch(old)));
      throw e;
    }
  }

  // ── Read-only tier guard ───────────────────────────────────────────────
  // The cloud deployment serves a Supabase read replica: its api/ directory
  // contains only GET handlers, so every write below is refused there. Refusing
  // HERE rather than letting the request go out matters because most of these
  // handlers update local state optimistically — without this the UI would
  // apply the change, fire a doomed request, then revert, which reads as a bug
  // instead of as the deliberate edge/cloud split it is.
  //
  // This is not a permission check. Authority genuinely lives on the on-site
  // server, which owns the broker and the hardware; the cloud tier is for
  // remote viewing.
  function assertWritable(action) {
    if (!isReadOnlyTier) return;
    throw new Error(
      `${action} is not available on the remote monitoring view. ` +
      'This deployment reads a replica; changes are made on the on-site server, ' +
      'which owns the hardware and the broker.');
  }

  // ── Enabling / disabling a channel ─────────────────────────────────────
  // Optimistic, because the operator is asserting a fact about the physical
  // world ("nothing is plugged into A2"). The one refusal — enabling a channel
  // with no calibration formula (409) — is ruled out by PortPowerButton before
  // the request goes out; any failure puts the flag back.
  async function setPortEnabledEntry(deviceId, moduleId, portId, enabled, reason) {
    // Before the optimistic update, not after: otherwise the toggle flips, a
    // doomed request goes out, and it snaps back.
    assertWritable('Switching a channel off');

    const patch = (on) => (d) => (d.id !== deviceId ? d : {
      ...d,
      modules: d.modules.map(m => (m.id !== moduleId ? m : {
        ...m,
        ports: m.ports.map(p => (p.id !== portId ? p : {
          ...p, enabled: on, status: on ? p.status : 'Disabled',
        })),
      })),
    });
    setAllDevicesState(prev => prev.map(patch(enabled)));
    try {
      await apiSetPortEnabled(deviceId, moduleId, portId, enabled, reason);
    } catch (e) {
      setAllDevicesState(prev => prev.map(patch(!enabled)));
      throw e;
    }
  }

  // ── Telemetry interval ──────────────────────────────────────────────────
  // Not optimistic: the card shows the node's own disco value, so it changes
  // only once the node has actually applied it.
  async function setTlmIntervalEntry(deviceId, ms) {
    assertWritable('Changing the telemetry interval');
    await apiSetTlmInterval(deviceId, ms);
  }

  // ── Assigning a channel's calibration formula ───────────────────────────
  // Optimistic like the enable toggle, so the power button unlocks at once;
  // a refused request puts the previous formula back and rethrows.
  async function assignPortFormulaEntry(deviceId, moduleId, portId, formulaLabel) {
    assertWritable('Assigning a calibration formula');
    let previous = null;
    const patch = (label) => (d) => (d.id !== deviceId ? d : {
      ...d,
      modules: d.modules.map(m => (m.id !== moduleId ? m : {
        ...m,
        ports: m.ports.map(p => {
          if (p.id !== portId) return p;
          previous = p.formulaLabel ?? null;
          return { ...p, formulaLabel: label };
        }),
      })),
    });
    setAllDevicesState(prev => prev.map(patch(formulaLabel)));
    try {
      await apiAssignPortFormula(deviceId, moduleId, portId, formulaLabel);
    } catch (e) {
      setAllDevicesState(prev => prev.map(patch(previous)));
      throw e;
    }
  }

  // ── Removing hardware ──────────────────────────────────────────────────
  // The backend is the authority on whether a removal is allowed (it refuses
  // with 409 while the hardware is still reporting), so we wait for it to
  // succeed BEFORE touching local state. Optimistically dropping the row first
  // would make a refused delete look like it worked until the next poll.
  async function removeDeviceEntry(deviceId) {
    assertWritable('Removing a device');
    await apiRemoveDevice(deviceId);
    setAllDevicesState(prev => prev.filter(d => d.id !== deviceId));
  }

  async function removeModuleEntry(deviceId, moduleId) {
    assertWritable('Removing a board');
    await apiRemoveModule(deviceId, moduleId);
    setAllDevicesState(prev => prev.map(d => (d.id !== deviceId ? d : {
      ...d, modules: d.modules.filter(m => m.id !== moduleId),
    })));
  }

  async function removePortEntry(deviceId, moduleId, portId) {
    assertWritable('Removing a channel');
    await apiRemovePort(deviceId, moduleId, portId);
    setAllDevicesState(prev => prev.map(d => (d.id !== deviceId ? d : {
      ...d,
      modules: d.modules.map(m => (m.id !== moduleId ? m : {
        ...m, ports: m.ports.filter(p => p.id !== portId),
      })),
    })));
  }

  function commandActuator(deviceId, actuatorId, out) {
    // Resolves to the envelope the SERVER built and published (what the node
    // actually receives), or null if nothing was sent. The Control page shows
    // that envelope under "View command", so it can never disagree with the
    // wire the way a locally built preview could.
    if (isReadOnlyTier) return Promise.resolve(null);

    const device = allDevicesState.find(d => d.id === deviceId);
    const actuator = device?.actuators?.find(a => a.id === actuatorId);
    if (!device || !actuator) return Promise.resolve(null);

    const mode = out.mode === 'bin' ? 'bin' : 'pwm';
    const state = out.state ? 1 : 0;
    const dur = Math.max(0, Math.round(Number(out.dur) || 0));

    // Optimistic: reflect the intent immediately as 'pending'. The REAL ack
    // lifecycle (started → completed/stopped, or failed/error) arrives through
    // the /devices poll, which mergeTelemetry folds in from the backend.
    setAllDevicesState(prev => prev.map(d => {
      if (d.id !== deviceId) return d;
      return {
        ...d,
        actuators: (d.actuators || []).map(a => {
          if (a.id !== actuatorId) return a;
          return {
            ...a,
            mode,
            state,
            // The server computes the corrected duty; until its answer the card
            // shows the operator's level (levelPct) at this frequency.
            freq: mode === 'pwm' && out.freq != null ? out.freq : a.freq,
            levelPct: mode === 'pwm' ? out.level : null,
            dur,
            lastAck: 'pending',
            lastAckMsg: null,
            updatedAt: Date.now(),
          };
        }),
      };
    }));

    // The backend resolves the broker `tid`, stamps a real cid, logs the
    // command and publishes it. On failure the actuator is flagged with the
    // server's reason, so the card says why instead of just "failed".
    return actuate(deviceId, {
      actuatorId,
      mode,
      state,
      level: mode === 'pwm' ? out.level : undefined,
      freq: mode === 'pwm' ? out.freq : undefined,
      dur,
    }).then(
      (res) => {
        const env = res?.envelope ?? null;
        // Reflect the duty the server actually sent, so the card's level check
        // (lib/actuation currentLevel) agrees before the next poll.
        if (env?.mode === 'pwm') {
          setAllDevicesState(prev => prev.map(d => (d.id !== deviceId ? d : {
            ...d,
            actuators: (d.actuators || []).map(a => (a.id === actuatorId ? { ...a, duty: env.duty, freq: env.freq } : a)),
          })));
        }
        return env;
      },
      (e) => {
        setAllDevicesState(prev => prev.map(d => (d.id !== deviceId ? d : {
          ...d,
          actuators: (d.actuators || []).map(a =>
            a.id === actuatorId
              ? { ...a, lastAck: 'failed', lastAckMsg: e?.message ?? 'command not sent', updatedAt: Date.now() }
              : a),
        })));
        return null;
      },
    );
  }

  // Not signed in → the whole app is just the auth screens. Everything
  // below this point can safely assume `currentUser`/`currentOrg` exist.
  // An invite or password-reset link: choose a password before anything else.
  if (passwordSetup) {
    return <SetPasswordPage />;
  }
  if (!currentUser) {
    return <AuthGate />;
  }

  function renderPage() {
    // One definition, three call sites (sensor-detail fallback, 'home',
    // default). Written out three times, the props drifted apart on every edit.
    const overview = (
      <DeviceOverview
        devices={orgDevices}
        onSelectSensor={handleSelectSensor}
        canEditMap={isDesigner}
        canEdit={isDesigner && !isReadOnlyTier}
        onRenameDevice={renameDeviceName}
        onRenameModule={renameModuleName}
        onRemoveDevice={removeDeviceEntry}
        onRemoveModule={removeModuleEntry}
        onRemovePort={removePortEntry}
        onSetPortEnabled={setPortEnabledEntry}
        onSetInterval={setTlmIntervalEntry}
        onAssignFormula={assignPortFormulaEntry}
        tenantId={currentOrg.id}
        creatorName={currentUser.fullName}
      />
    );

    // Sensor detail takes priority when a sensor is selected on the home page
    if (currentPage === 'home' && selectedSensor) {
      const device = orgDevices.find(d => d.id === selectedSensor.deviceId);
      const module = device?.modules.find(m => m.id === selectedSensor.moduleId);
      const port   = module?.ports.find(p => p.id === selectedSensor.portId);

      // Defensive fallback: if the port this view pointed at is no longer
      // reported (board/node disconnected), don't crash — drop back to Overview.
      if (!device || !module || !port) return overview;

      return (
        <SensorDetail
          device={device}
          module={module}
          port={port}
          onBack={handleBackFromDetail}
          onUpdatePort={updates => updatePort(device.id, module.id, port.id, updates)}
        />
      );
    }

    switch (currentPage) {
      case 'home':
        return overview;
      case 'notifications':
        return (
          <Notifications
            notifications={orgNotifications}
            onMarkRead={markNotificationReadEntry}
            readOnly={isReadOnlyTier}
            onMarkAllRead={markAllNotificationsReadEntry}
            onUpdate={updateNotificationsEntry}
          />
        );
      case 'calibration':
        return <Calibration devices={orgDevices} onAssignFormula={assignPortFormulaEntry} />;
      case 'control':
        return <Actuators devices={orgDevices} onCommandActuator={commandActuator} canEdit={isDesigner && !isReadOnlyTier} onRenameActuator={renameActuatorName} orgName={currentOrg?.name ?? tenantSlug} />;
      case 'team':
        return <Team />;
      case 'guide':
        return <Guide onNavigate={handleNavigate} />;
      default:
        return overview;
    }
  }

  return (
    <div className="app-shell">
      <Sidebar
        currentPage={currentPage}
        onNavigate={handleNavigate}
        unreadCount={unreadCount}
      />
      <main className="app-main">
        <ConnectionBanner />
        {/* Keyed by what is on screen, so moving to another page or sensor
            clears an error instead of leaving it stuck. */}
        <ErrorBoundary
          key={`${currentPage}|${selectedSensor ? Object.values(selectedSensor).join('|') : ''}`}
          onReset={() => handleNavigate('home')}
        >
          {renderPage()}
        </ErrorBoundary>
      </main>
    </div>
  );
}
