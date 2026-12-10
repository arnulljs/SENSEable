// api.js ────────────────────────────────────────────────────────────────────
// The single seam between the React app and whichever tier is answering.
//
// TWO TIERS, ONE CLIENT
//   edge   — Express on the local network, full read/write, MQTT publication.
//            VITE_API_URL unset  ->  http://localhost:4000
//   cloud  — Vercel serverless functions over Supabase, READ-ONLY.
//            VITE_API_URL set to '' -> same-origin '/api/...'
//
// Both tiers return byte-identical shapes (senseable-api/src/read.js and
// SENSEable/api/_read.js are mirrors of each other), so nothing downstream of
// this file needs to know which one it's talking to.
//
// TENANCY
// Every request must declare a tenant. The cloud tier resolves it through
// resolve_tenant() and then runs the whole transaction under RLS as
// senseable_app, so a handler bug physically cannot read another tenant's
// rows. It FAILS CLOSED: no tenant -> 400, not "all tenants".
//
// The slug is held at module scope rather than threaded through all ~25
// exported functions. App.jsx calls setTenant() whenever the signed-in
// organization changes; every request after that carries x-tenant-id.

// Where the API is. A production build talks to its OWN origin: on Vercel that
// is the cloud functions, and the copy the edge server serves (public/) talks to
// the edge. Only `npm run dev` (Vite on :5173, no API of its own) defaults to the
// local backend. This used to default to http://localhost:4000 for every build,
// so the deployed site called the viewer's own machine — which the edge's CORS
// allowlist refuses, hence a permanent "Cannot reach the server" on Vercel.
const BASE = import.meta.env?.VITE_API_URL
  ?? (import.meta.env?.DEV ? 'http://localhost:4000' : '');

// ── Cloud-first connection state ────────────────────────────────────────────
// Under cloud-first the cloud tier is the PRIMARY: it holds live telemetry
// straight from the broker, and it now accepts writes as well as reads. The edge
// server is the mirror and the failover ingest point.
//
// WHY THERE IS NO AUTOMATIC FETCH FAILOVER TO THE EDGE
// A browser will not let an https page fetch http://192.168.x.x. That is mixed
// content: no CSP entry, no flag and no header gets around it, so silently
// retrying against the LAN would produce a confusing second failure rather than
// a working dashboard. The edge therefore serves its OWN copy of this app
// (see SENSEable-API/src/server.js), and during an outage the operator opens
// that instead. This module's job is to notice the outage and say so clearly,
// with the address to open.
//
// VITE_EDGE_URL is only used as that hint, unless this page is itself being
// served over http from the LAN — in which case same-origin requests are
// already talking to the edge and no switch is needed at all.
const EDGE_HINT = import.meta.env?.VITE_EDGE_URL ?? '';

const listeners = new Set();
let connection = { state: 'unknown', tier: null, since: Date.now(), edgeHint: EDGE_HINT };

/** Subscribe to connection changes. Returns an unsubscribe function. */
export function onConnectionChange(fn) {
  listeners.add(fn);
  fn(connection);
  return () => listeners.delete(fn);
}

export const getConnection = () => connection;

function setConnection(state, extra = {}) {
  if (connection.state === state && !Object.keys(extra).length) return;
  connection = { ...connection, state, ...extra, since: Date.now() };
  for (const fn of listeners) { try { fn(connection); } catch { /* a bad listener must not break transport */ } }
}

/**
 * Report which tier answered and whether the hardware is currently failed over.
 * Called from App.jsx after a health poll. `route` comes from the edge's MQTT
 * observation (ROUTE_CLOUD_FIRST / ROUTE_LOCAL_FAILOVER); the cloud tier cannot
 * see the broker, so it reports staleness instead.
 */
export function reportHealth(health) {
  setConnection('online', {
    tier: health?.tier ?? (isReadOnlyTier ? 'cloud' : 'edge'),
    route: health?.mqtt?.route ?? null,
    newestTelemetryAgeMs: health?.newestTelemetryAgeMs ?? null,
    staleAfterMs: health?.staleAfterMs ?? null,
  });
}

export const fetchHealth = () => get('/health');

// ── Tenant scoping ──────────────────────────────────────────────────────────

let currentTenant = null;

/**
 * Declare which tenant subsequent requests belong to. Pass the SLUG
 * (tenants.slug in Postgres — 'aquatech', 'llba'), not the AuthContext org id.
 * They happen to be equal for the two seeded organizations, but an org created
 * through the UI gets a generated id and a slugify()'d slug, and only the slug
 * exists server-side.
 *
 * Pass null on sign-out so a stale tenant can't leak into the next session.
 */
export function setTenant(slug) {
  currentTenant = slug || null;
}

// Who is signed in, for the actuation history's "issued by" on the EDGE. The
// cloud tier ignores these headers and takes the name from the verified
// Supabase session; the edge has no per-user auth, so it records what the
// dashboard reports here (marked "on-site"). URI-encoded: fetch() refuses
// non-ASCII header values, and names are not ASCII-only.
let currentActor = null;
export function setActor(actor) {
  currentActor = actor?.name ? { name: String(actor.name), role: actor.role ? String(actor.role) : '' } : null;
}

/**
 * True when this build is pointed at a tier that cannot accept writes.
 *
 * It is now FALSE for the cloud tier as well. Cloud-first moved configuration
 * authority to Supabase, and api/_write.js gives the Vercel deployment real
 * PATCH/POST/PUT/DELETE routes under the same RLS as the reads, so hiding those
 * controls would disable the dashboard's whole purpose for a remote operator.
 *
 * The name and export are kept so App.jsx and the page components need no
 * changes, and so the flag has somewhere to live if a genuinely read-only
 * deployment is ever wanted again (set VITE_READ_ONLY=true).
 *
 * The 405 branch in fail() stays regardless: an OLD cloud deployment that has
 * not been updated alongside this build will still answer 404/405 to a write,
 * and that needs a message a human can act on.
 */
// Same-origin over https is the Vercel deployment; the edge server is only ever
// reached over http (LAN or localhost), including when it serves this app itself.
export const isCloudTier = BASE === '' && typeof window !== 'undefined'
  && window.location.protocol === 'https:';
export const isReadOnlyTier = import.meta.env?.VITE_READ_ONLY === 'true';

// ── Transport ───────────────────────────────────────────────────────────────

function headers(extra) {
  const h = { ...extra };
  // Omitted entirely rather than sent empty: the server distinguishes "no
  // tenant declared" (400) from "unknown tenant" (404), and an empty string
  // would muddy that into a confusing 404.
  if (currentTenant) h['x-tenant-id'] = currentTenant;
  if (currentActor && !isCloudTier) {
    h['x-user-name'] = encodeURIComponent(currentActor.name);
    if (currentActor.role) h['x-user-role'] = encodeURIComponent(currentActor.role);
  }
  return h;
}

// Turns transport failures into messages that say what actually went wrong.
// A bare "GET /devices -> 405" sent someone debugging the database for an hour
// when the real answer was "that tier doesn't accept writes."
async function fail(method, path, res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body?.error ? ` — ${body.error}` : '';
  } catch {
    // Non-JSON body (an HTML error page, or an empty 502). Nothing to add.
  }

  if (res.status === 400 && !currentTenant) {
    return new Error(
      `${method} ${path} — no organization selected. ` +
      'The API is tenant-scoped and refuses unscoped reads.');
  }
  // READ-ONLY CHECK MUST COME FIRST. The cloud tier's api/ directory contains
  // only GET handlers, so a PATCH/POST/DELETE never reaches readHandler's 405 —
  // Vercel has no route for it and answers 404. Testing for the tenant case
  // first therefore blamed a perfectly healthy tenant for what is really "this
  // deployment doesn't accept writes", which is exactly the wrong thing to tell
  // someone whose dashboard is streaming that tenant's live data.
  if (res.status === 405 || (isReadOnlyTier && method !== 'GET')) {
    return new Error(
      `${method} ${path} — this is the remote monitoring view, which is read-only. ` +
      'Channel changes, calibration and commands are made on the on-site server.');
  }
  if (res.status === 404 && currentTenant) {
    return new Error(
      `${method} ${path} — organization '${currentTenant}' has no data on this tier. ` +
      'It may exist only in this browser and never have been provisioned server-side.');
  }
  return new Error(`${method} ${path} -> ${res.status}${detail}`);
}

// A fetch() that REJECTS is a different failure from one that returns 500: the
// request never reached a server. Under cloud-first that is the exact signature
// of the outage the whole architecture exists to survive, so it is surfaced as a
// connection state rather than buried in a per-call error toast.
// The cloud tier binds every request to the signed-in user's organisation by
// verifying their Supabase access token; x-tenant-id alone is no longer
// accepted there. The edge (plain http on the LAN) does not check it, and adding
// an Authorization header would force a CORS preflight it isn't configured for,
// so it is sent to the cloud only. Imported lazily so this module still loads
// where the Supabase env is absent (node-side tests, the edge's own build).
async function authHeader() {
  if (!isCloudTier) return {};
  const { supabase } = await import('./lib/supabase');
  const { data } = await supabase.auth.getSession();   // refreshes if expired
  const token = data?.session?.access_token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function request(method, path, body) {
  const auth = await authHeader();
  let res;
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: body == null
        ? headers(auth)
        : headers({ ...auth, 'Content-Type': 'application/json' }),
      body: body == null ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    setConnection('unreachable', { tier: isCloudTier ? 'cloud' : 'edge' });
    throw new Error(
      `${method} ${path} — cannot reach the ${isCloudTier ? 'cloud' : 'on-site'} server. ` +
      (EDGE_HINT
        ? `While the link is down, open the on-site dashboard at ${EDGE_HINT}.`
        : 'Check the network connection.') +
      ` (${err.message})`);
  }

  // Any answered request proves the tier is up, including an error response —
  // so this has to run BEFORE the !res.ok throw. It ran after it, which meant a
  // single 4xx/5xx route could never clear the "Cannot reach the server" banner
  // even though the server was plainly answering.
  if (connection.state !== 'online') setConnection('online', { tier: isCloudTier ? 'cloud' : 'edge' });
  if (!res.ok) throw await fail(method, path, res);
  return res.json();
}

const get = (path) => request('GET', path);
const send = (method, path, body) => request(method, path, body);

// On-site sign-in: served only by the edge server (SENSEable-API routes.js),
// for outages when Supabase Auth is unreachable. Never asked of the cloud tier.
export const fetchLocalLogin = () => get('/local-login');
export const localSignIn = (org, password) => send('POST', '/local-login', { org, password });

// ── Reads ───────────────────────────────────────────────────────────────────

export const fetchDevices = () => get('/devices');
export const fetchNotifications = () => get('/notifications');
export const fetchFormulas = () => get('/formulas');
// Sensor placements on the interactive map, shared by the whole organization.
// PUT replaces the tenant's whole set: [{ deviceId, moduleId, portId, x, y }].
export const fetchMapSensors = () => get('/map-sensors');
export const saveMapSensors = (list) => send('PUT', '/map-sensors', list);
// Saved map layouts ("Save as Profile"), shared by the whole organization and
// identical on both tiers. Saving under an existing name replaces it.
export const fetchMapProfiles = () => get('/map-profiles');
// Global settings: { driverDelayUs } for the PWM output ranges.
export const fetchSettings = () => get('/settings');
export const saveMapProfile = (name, layout) => send('PUT', '/map-profiles', { name, layout });
export const deleteMapProfile = (id) => send('DELETE', `/map-profiles/${encodeURIComponent(id)}`);

// ── Writes (edge tier only — 405 on cloud) ──────────────────────────────────

export const markAllNotificationsRead = () => send('POST', '/notifications/read-all');
export const markNotificationRead = (id) => send('POST', `/notifications/${id}/read`);
// action: 'read' | 'delete'
export const updateNotifications = (ids, action) => send('POST', '/notifications/bulk', { ids, action });
export const createFormula = (label, formula, calibration = null) =>
  send('POST', '/formulas', { label, formula, ...(calibration ? { calibration } : {}) });
export const deleteFormula = (id) => send('DELETE', `/formulas/${id}`);
// One port's calibration formula (null clears it). Addressed through the
// device, because a board address alone is shared by every node at 0x48.
export const assignPortFormula = (deviceId, moduleId, portId, formulaLabel) =>
  send('PUT',
    `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}/ports/${encodeURIComponent(portId)}/formula`,
    { formulaLabel });

// ── Sensor metadata and profiles (Edit Sensor) ──────────────────────────────
export const updatePortConfig = (deviceId, moduleId, portId, config) =>
  send('PATCH',
    `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}/ports/${encodeURIComponent(portId)}`,
    config);
export const fetchSensorProfiles = () => get('/sensor-profiles');
export const createSensorProfile = (profile) => send('POST', '/sensor-profiles', profile);
export const deleteSensorProfile = (id) => send('DELETE', `/sensor-profiles/${encodeURIComponent(id)}`);

// ── Renames (persist to the DB; response echoes the updated device) ─────────

export const renameDevice = (deviceId, name) =>
  send('PATCH', `/devices/${encodeURIComponent(deviceId)}`, { name });
export const renameModule = (deviceId, moduleId, name) =>
  send('PATCH', `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}`, { name });
export const renameActuator = (deviceId, actuatorId, name) =>
  send('PATCH', `/devices/${encodeURIComponent(deviceId)}/actuators/${encodeURIComponent(actuatorId)}`, { name });

// ── Enabling / disabling a channel ──────────────────────────────────────────
// An ADS1115 input with nothing wired to it floats and reads leakage voltage,
// which is indistinguishable from a real signal downstream. Disabling tells the
// server to stop monitoring and recording it, and asks the firmware (via
// sensor_port_down) to stop sampling it at source.
export const setPortEnabled = (deviceId, moduleId, portId, enabled, reason = null) =>
  send('PATCH',
    `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}/ports/${encodeURIComponent(portId)}/enabled`,
    { enabled, reason });

// ── Removing hardware from the inventory ────────────────────────────────────
// Only permitted while the target is offline. Hardware that has merely gone
// quiet is kept (reading Offline) so its calibration and naming survive a
// dropped connection; the backend answers 409 if you try to remove something
// that's still reporting.
export const removeDevice = (deviceId) =>
  send('DELETE', `/devices/${encodeURIComponent(deviceId)}`);
export const removeModule = (deviceId, moduleId) =>
  send('DELETE', `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}`);
export const removePort = (deviceId, moduleId, portId) =>
  send('DELETE', `/devices/${encodeURIComponent(deviceId)}/modules/${encodeURIComponent(moduleId)}/ports/${encodeURIComponent(portId)}`);

/**
 * Render a MAC-derived node id as the MAC bytes it encodes, for display next to
 * the id. Returns null for legacy ids like "N001" — the caller's cue to show
 * nothing rather than a misleading placeholder.
 */
export function macSuffixOf(nodeId) {
  const m = /^NODE-([0-9A-Fa-f]{6})$/.exec(nodeId ?? '');
  if (!m) return null;
  const h = m[1].toUpperCase();
  return `${h.slice(0, 2)}:${h.slice(2, 4)}:${h.slice(4, 6)}`;
}

// ── Downward commands (actuate / bus_recovery / sensor_port_up|down) ─────────
// The backend resolves the broker `tid` from tenants.mqtt_tid, builds the exact
// wire envelope, logs it (cid), and publishes to usc/thesis/{tid}/{nid}/cmd if a
// broker is connected. It returns { ok, cid, topic, published, envelope }.
const sendCommand = (deviceId, action, params = {}) =>
  send('POST', '/commands', { deviceId, action, ...params });

// Actuate an output. Target by actuatorId (preferred) or a raw port (1..6 /
// "OUT3"). mode 'bin' -> pass state 0|1; mode 'pwm' -> pass duty 0..255.
// PWM takes `level`: percent of output at the load. The server corrects it for
// the driver delay and sends the 0-255 count; `freq` is required with it.
export const actuate = (deviceId, { actuatorId, port, mode, state, level, dur = 0, freq }) =>
  sendCommand(deviceId, 'actuate', { actuatorId, port, mode, state, level, dur, freq });

// Telemetry interval, 5 s – 1 h. The node ACKs, then republishes disco; the
// dashboard shows device.tlmIntervalMs (from disco), never the value sent.
export const setTlmInterval = (deviceId, ms) => sendCommand(deviceId, 'set_interval', { ms });

// One port's stored readings since an ISO time (oldest first), for export.
// Actuation history: one row per actuate command (who, when, strength, result,
// on-time). Every filter is optional; newest first.
export const fetchActuations = ({ deviceId, port, since, until, limit, offset } = {}) => {
  const q = new URLSearchParams();
  if (deviceId) q.set('device', deviceId);
  if (port) q.set('port', port);
  if (since) q.set('since', since);
  if (until) q.set('until', until);
  if (limit) q.set('limit', String(limit));
  if (offset) q.set('offset', String(offset));
  const qs = q.toString();
  return get(`/actuations${qs ? `?${qs}` : ''}`);
};

export const fetchReadings = ({ deviceId, moduleId, portId, since }) =>
  get(`/readings?${new URLSearchParams({ device: deviceId, module: moduleId, port: portId, since })}`);

// One page of a port's stored readings, newest first, with the total.
export const fetchReadingsPage = ({ deviceId, moduleId, portId, limit, offset }) =>
  get(`/readings?${new URLSearchParams({ device: deviceId, module: moduleId, port: portId, limit, offset })}`);
