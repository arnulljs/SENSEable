// api/_read.js — MIRROR of senseable-api/src/read.js. Keep the two identical.
// Direct-SQL read models. These return JSON *byte-identical* to what the
// cache-backed projections in store.js produce, so the same frontend can be
// served by either tier without noticing which one answered.
//
// WHY THIS EXISTS
// store.js keeps a hydrated in-memory cache and projects out of it. That's the
// right design for the edge server: one long-lived process, telemetry arriving
// continuously, reads served from RAM. It cannot work in a serverless function,
// which starts cold, serves one request, and dies — there is no process to hold
// a cache, and hydrating the whole store per request would be absurd.
//
// So the cloud read API queries Postgres directly. Both tiers import THIS file,
// which is the point: one implementation, so the two can't drift into
// disagreeing about what a device looks like.
//
// TENANT SCOPING
// These functions never set app.current_tenant themselves — the caller owns
// that, because the two tiers do it differently:
//
//   edge/Express    withTenant(uuid, c => readDevices(c))     RLS-enforced
//   cloud/Vercel    BEGIN; set_config(...); readDevices(c)    RLS-enforced
//   edge hydration  adminPool + { tenantSlug } filter         RLS-exempt
//
// The optional tenantSlug filter is what makes the third case work; under RLS
// it's redundant but harmless, and it keeps one code path for all three.

const HISTORY_CAP = Number(process.env.HISTORY_CAP ?? 40);
// Presence here is judged from devices.last_seen, which only moves when the
// Lambda bridge runs (once a minute) or the sync worker pushes. With the edge's
// bare 30 s window a node publishing every few seconds showed Offline for about
// half of every minute. So the window is the edge's plus that refresh lag.
// A node that really drops still shows Offline promptly: the broker publishes its
// LWT (~1.5x keepalive after the socket dies) and lwt_online === false forces
// Offline below, whatever this window says.
//
// PER NODE, like the edge's staleMsFor(): three missed rows at the interval the
// node declared in disco (devices.tlm_interval_ms), never less than STALE_MS.
// Firmware 2026-10-29 defaults to 60 s and goes up to 1 h, so one fixed window
// showed every slower node Offline between rows.
const BASE_STALE_MS = Number(process.env.STALE_MS ?? 30_000);
const REFRESH_LAG_MS = Number(process.env.CLOUD_REFRESH_LAG_MS ?? 60_000);
export const staleWindowMs = (intervalMs) =>
  Math.max(BASE_STALE_MS, 3 * (Number(intervalMs) || 0)) + REFRESH_LAG_MS;

// Mirrors store.js: "active" = reported within the staleness window. The UI uses
// it to decide whether a remove button is offered, so both tiers must agree.
const freshly = (ts, now, ms) => ts != null && now - new Date(ts).getTime() <= ms;

// Board-status rollup — must match deriveModuleStatus() in status.js exactly, or
// the same board would show a different colour depending on which tier answered.
const RANK = { Offline: 3, Fault: 2, Warning: 1, Normal: 0 };
const UI_TO_DEVICE = { Offline: 'offline', Fault: 'fault', Warning: 'warning', Normal: 'online' };

// The frontend's device id is `${slug}:${nodeId}` — globally unique across
// tenants, unlike the firmware's hardcoded node_id.
export const deviceKey = (slug, nodeId) => `${slug}:${nodeId}`;

// Timestamp rendering is DISPLAY formatting, and it must not depend on where
// the code happens to run. toLocaleString() with no timeZone uses the host's
// zone: UTC+8 on the on-site edge server, UTC on a Vercel function. Left
// implicit, the same reading would render eight hours apart depending on which
// tier answered — the kind of bug that looks like corrupt data. Pin it.
const TZ = process.env.DISPLAY_TZ ?? 'Asia/Manila';
export function fmtTs(d) {
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
    timeZone: TZ,
  });
}

// ── Devices (the big one) ───────────────────────────────────────────────────
export async function readDevices(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];

  const { rows } = await client.query(`
    SELECT
      d.device_id, d.node_id, d.name AS device_name, d.status AS device_status,
      d.comm_mode, d.uptime_s, d.rssi, d.free_heap, d.last_seen, d.lwt_online, d.tlm_interval_ms,
      d.active_hw_mode, d.wifi_ssid, d.cell_apn, d.target_broker, d.last_config_sync,
      d.last_reset, d.last_crash_step, d.last_crash_task, d.prev_uptime_s, d.last_disconnect,
      t.tenant_id, t.slug AS tenant_slug,
      m.module_id, m.i2c_address, m.name AS module_name,
      m.last_seen AS module_last_seen, m.configured AS module_configured,
      p.port_id, p.port_code, p.port_index, p.label, p.unit,
      p.range_min, p.range_max, p.safe_min, p.safe_max, p.active_flag,
      p.last_value, p.last_status, p.last_seen AS port_last_seen,
      p.configured AS port_configured, p.enabled AS port_enabled,
      p.disabled_reason, p.conn_state, p.last_code,
      d.configured AS device_configured,
      f.label AS formula_label
    FROM devices d
    JOIN tenants t ON t.tenant_id = d.tenant_id
    LEFT JOIN modules m ON m.device_id = d.device_id
    LEFT JOIN ports   p ON p.module_id = m.module_id
    LEFT JOIN calibration_formulas f ON f.formula_id = p.formula_id
    ${filter}
    ORDER BY t.slug, d.node_id, m.i2c_address, p.port_index`, params);

  const byDevice = new Map();
  const portUuids = [];

  for (const r of rows) {
    const id = deviceKey(r.tenant_slug, r.node_id);
    if (!byDevice.has(id)) {
      byDevice.set(id, {
        id,
        tenantId: r.tenant_slug,
        name: r.device_name,
        nodeId: r.node_id,
        status: r.device_status,
        commMode: r.comm_mode,
        uptime: Number(r.uptime_s ?? 0),
        rssi: r.rssi,
        freeHeap: r.free_heap,
        lastSeen: r.last_seen ? new Date(r.last_seen).getTime() : null,
        // Configuration twin (API migration 019): what the node last reported on
        // its retained config topic. Read-only.
        hwConfig: r.last_config_sync ? {
          mode: r.active_hw_mode, ssid: r.wifi_ssid, apn: r.cell_apn,
          broker: r.target_broker, syncedAt: new Date(r.last_config_sync).getTime(),
          // Why the node last restarted (API migration 024); crash fields only
          // after a crash.
          reset: r.last_reset ?? null, crashStep: r.last_crash_step ?? null,
          crashTask: r.last_crash_task ?? null, prevUptimeS: r.prev_uptime_s ?? null,
          // Last network outage (API migration 025), absent until the first one.
          lastDisconnect: r.last_disconnect ?? null,
        } : null,
        configured: r.device_configured ?? true,
        modules: [],
        actuators: [],
        _uuid: r.device_id,
        _lastSeenRaw: r.last_seen,
        _lwtOnline: r.lwt_online ?? null,
        tlmIntervalMs: r.tlm_interval_ms ?? null,
      });
    }
    const dev = byDevice.get(id);
    // A device with no expansion board LEFT JOINs to nulls — it must still
    // appear, with modules: []. The frontend renders "No modules detected".
    if (!r.module_id) continue;

    let mod = dev.modules.find((m) => m._uuid === r.module_id);
    if (!mod) {
      mod = { id: r.i2c_address, address: r.i2c_address, name: r.module_name,
              ports: [], _uuid: r.module_id,
              lastSeen: r.module_last_seen ? new Date(r.module_last_seen).getTime() : null,
              configured: r.module_configured ?? true,
              _lastSeenRaw: r.module_last_seen };
      dev.modules.push(mod);
    }
    if (!r.port_id) continue;

    portUuids.push(r.port_id);
    mod.ports.push({
      id: r.port_code,
      label: r.label,
      unit: r.unit,
      value: r.last_value,
      rangeMin: r.range_min,
      rangeMax: r.range_max,
      safeMin: r.safe_min,
      safeMax: r.safe_max,
      status: r.last_status ?? 'Offline',
      history: [],
      activeFlag: r.active_flag,
      // The node's own report from its last discovery packet (migration 022).
      // NULL until it sends one — not guessed from active_flag, which only ever
      // meant "had readings" and showed up as a made-up node state.
      connState: r.conn_state ?? null,
      masked: false,
      lastSeen: r.port_last_seen ? new Date(r.port_last_seen).getTime() : null,
      configured: r.port_configured ?? true,
      enabled: r.port_enabled ?? true,
      disabledReason: r.disabled_reason ?? null,
      _uuid: r.port_id,
      _lastSeenRaw: r.port_last_seen,
      _formulaLabel: r.formula_label ?? null,
      _code: r.last_code ?? null,
    });
  }

  await attachHistory(client, byDevice, portUuids);
  await attachActuators(client, byDevice, tenantSlug);

  // Strip internals so the payload matches projectDevices() exactly.
  const now = Date.now();
  return [...byDevice.values()].map((d) => {
    const win = staleWindowMs(d.tlmIntervalMs);
    const modules = d.modules.map((m) => {
      const ports = m.ports.map((p) => ({
        id: p.id, label: p.label, unit: p.unit,
        value: p.value, rangeMin: p.rangeMin, rangeMax: p.rangeMax,
        safeMin: p.safeMin, safeMax: p.safeMax,
        // last_status is the value persisted at the last successful reading, so
        // it stays "Normal" forever once a sensor dies. The edge tier recomputes
        // status live against STALE_MS; without the same check here, the cloud
        // dashboard would cheerfully show a green gauge for a channel that
        // stopped reporting days ago.
        status: p.enabled === false
          ? 'Disabled'
          : (freshly(p._lastSeenRaw, now, win) ? p.status : 'Offline'),
        history: p.history,
        activeFlag: p.activeFlag, connState: p.connState ?? null, masked: !!p.masked,
        lastSeen: p.lastSeen ?? null,
        active: freshly(p._lastSeenRaw, now, win),
        configured: p.configured ?? true,
        enabled: p.enabled !== false,
        disabledReason: p.disabledReason ?? null,
        formulaLabel: p._formulaLabel ?? null,
        code: p._code ?? null,   // latest window's status code (2 = saturated)
      }));
      const modActive = freshly(m._lastSeenRaw, now, win) || ports.some((p) => p.active);
      const considered = ports.map((p) => p.status).filter((x) => x !== 'Disabled');
      let worst = 'Normal';
      for (const st of considered) {
        // Matches deriveModuleStatus(): a single dead sensor is a warning about
        // the board, not proof the board itself is gone.
        const asNode = st === 'Offline' ? 'Warning' : st;
        if (RANK[asNode] > RANK[worst]) worst = asNode;
      }
      return {
        id: m.id, address: m.address, name: m.name,
        lastSeen: m.lastSeen ?? null,
        active: modActive,
        configured: m.configured ?? true,
        // Reporting with every channel off is online, as in deriveModuleStatus().
        status: !modActive ? 'offline' : (UI_TO_DEVICE[worst] ?? 'offline'),
        ports,
      };
    });
    return {
      id: d.id, tenantId: d.tenantId, name: d.name, nodeId: d.nodeId,
      // devices.status is whatever the edge persisted with the node's LAST
      // packet — 'online', forever, once a node goes silent (nothing is written
      // when a node stops). Ports and boards were already checked against
      // staleness here; the device itself was not, so a node unplugged eleven
      // days ago still drew a green dot on the deployed dashboard.
      // Mirror the edge's isDeviceActive(): a false LWT means the socket dropped,
      // so offline now, whatever staleness says.
      status: (d._lwtOnline !== false && freshly(d._lastSeenRaw, now, win)) ? d.status : 'offline',
      commMode: d.commMode,
      uptime: d.uptime, rssi: d.rssi, freeHeap: d.freeHeap,
      lastSeen: d.lastSeen ?? null,
      hwConfig: d.hwConfig,
      tlmIntervalMs: d.tlmIntervalMs,
      active: d._lwtOnline !== false && (freshly(d._lastSeenRaw, now, win) || modules.some((m) => m.active)),
      configured: d.configured ?? true,
      modules,
      actuators: d.actuators ?? [],
    };
  });
}

// Most-recent HISTORY_CAP readings per port, oldest-first (chart order).
// row_number() windows per port so one query covers every port rather than
// N round-trips — which matters a lot more over a WAN than on localhost.
async function attachHistory(client, byDevice, portUuids) {
  if (!portUuids.length) return;

  const { rows } = await client.query(`
    SELECT port_id, ts, value, status, origin, code, n, win_ms, value_min, value_max, received_at FROM (
      SELECT port_id, ts, value, status, origin, code, n, win_ms, value_min, value_max, received_at,
             row_number() OVER (PARTITION BY port_id ORDER BY ts DESC) AS rn
      FROM readings
      WHERE port_id = ANY($1::uuid[])
    ) x WHERE rn <= $2 ORDER BY ts ASC`, [portUuids, HISTORY_CAP]);

  const byPort = new Map();
  for (const r of rows) {
    if (!byPort.has(r.port_id)) byPort.set(r.port_id, []);
    // origin 'local' in the CLOUD database means the reading was recorded by
    // the edge during a failover and uploaded afterwards by the sync worker —
    // data recovered from the local backup rather than received live.
    byPort.get(r.port_id).push({
      timestamp: fmtTs(new Date(r.ts)), value: r.value, status: r.status,
      source: r.origin ?? 'cloud',
      // Window statistics (API migration 024), same shape as the edge's
      // historyStats(); null on rows from older firmware.
      code: r.code ?? null, n: r.n ?? null, winMs: r.win_ms ?? null,
      min: r.value_min ?? null, max: r.value_max ?? null,
      // Exact times for the JSON export (latency analysis): `timestamp` above
      // is display-only and drops the seconds. receivedAt = when the row
      // reached the cloud database (API migration 026); null on older rows.
      ts: new Date(r.ts).toISOString(),
      receivedAt: r.received_at ? new Date(r.received_at).toISOString() : null,
    });
  }
  for (const d of byDevice.values())
    for (const m of d.modules)
      for (const p of m.ports) p.history = byPort.get(p._uuid) ?? [];
}

async function attachActuators(client, byDevice, tenantSlug) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT a.actuator_code, a.name, a.port, a.channel, a.gpio, a.mode,
           a.state, a.duty, a.dur, a.freq, lc.level_pct, a.last_ack, a.last_ack_msg, a.updated_at,
           d.node_id, t.slug
    FROM actuators a
    JOIN devices d ON d.device_id = a.device_id
    JOIN tenants t ON t.tenant_id = a.tenant_id
    -- The level the operator asked for comes from the output's latest command
    -- that wasn't refused, not from the actuator row: that row is rewritten by
    -- acks, the node's own reports and the tier sync, any of which can carry an
    -- older copy. Same query in senseable-api src/store.js (ACTUATOR_LEVEL_JOIN).
    LEFT JOIN LATERAL (
          SELECT c.level_pct FROM commands c
          WHERE c.device_id = a.device_id AND c.action = 'actuate'
            AND c.port = CASE WHEN a.port ~ '^OUT[1-8]$' THEN substring(a.port from 4)::smallint END
            AND c.status NOT IN ('failed', 'error', 'expired', 'rejected')
          ORDER BY c.created_at DESC LIMIT 1) lc ON true
    ${filter}
    ORDER BY a.port`, params);

  for (const a of rows) {
    const dev = byDevice.get(deviceKey(a.slug, a.node_id));
    if (!dev) continue;
    dev.actuators.push({
      id: a.actuator_code, name: a.name, port: a.port,
      channel: a.channel, gpio: a.gpio, mode: a.mode,
      state: a.state, duty: a.duty, dur: a.dur, freq: a.freq,
      levelPct: a.level_pct == null ? null : Number(a.level_pct),
      lastAck: a.last_ack, lastAckMsg: a.last_ack_msg,
      updatedAt: new Date(a.updated_at).getTime(),
    });
  }
}

// ── Smaller read models ─────────────────────────────────────────────────────
// ═══ MIRROR BEGIN config-reads ═══ byte-identical copy in SENSEable-API src/config.js;
// scripts/drift-check.mjs fails if the two differ. Edit both or neither.
export async function readNotifications(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'AND t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT n.notification_id, n.type, n.title, n.message, n.is_read,
           n.created_at, t.slug
    FROM notifications n JOIN tenants t ON t.tenant_id = n.tenant_id
    WHERE n.deleted_at IS NULL ${filter}
    ORDER BY n.created_at DESC`, params);
  return rows.map((n) => ({
    id: n.notification_id, tenantId: n.slug, type: n.type,
    title: n.title, message: n.message,
    time: fmtTs(new Date(n.created_at)), read: n.is_read,
    createdAt: new Date(n.created_at).getTime(),   // for filtering and sorting
  }));
}

export async function readFormulas(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT f.formula_id, f.label, f.expression, f.calibration, t.slug
    FROM calibration_formulas f JOIN tenants t ON t.tenant_id = f.tenant_id
    ${filter}
    ORDER BY f.created_at`, params);
  return rows.map((f) => ({
    id: f.formula_id, tenantId: f.slug, label: f.label, formula: f.expression,
    calibration: f.calibration ?? null,   // how it was obtained (migration 021)
  }));
}

export async function readSensorProfiles(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT p.profile_id, p.name, p.label, p.unit, p.range_min, p.range_max,
           p.safe_min, p.safe_max, t.slug
    FROM sensor_profiles p JOIN tenants t ON t.tenant_id = p.tenant_id
    ${filter}`, params);
  return rows.map((p) => ({
    id: p.profile_id, tenantId: p.slug, name: p.name, label: p.label, unit: p.unit,
    rangeMin: p.range_min, rangeMax: p.range_max,
    safeMin: p.safe_min, safeMax: p.safe_max,
  }));
}

export async function readMapSensors(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT ms.map_sensor_id, ms.x, ms.y, t.slug,
           d.node_id, m.i2c_address, p.port_code
    FROM map_sensors ms
    JOIN tenants t ON t.tenant_id = ms.tenant_id
    JOIN ports   p ON p.port_id   = ms.port_id
    JOIN modules m ON m.module_id = p.module_id
    JOIN devices d ON d.device_id = m.device_id
    ${filter}`, params);
  return rows.map((r) => ({
    id: r.map_sensor_id, x: r.x, y: r.y, tenantId: r.slug,
    deviceId: deviceKey(r.slug, r.node_id),
    moduleId: r.i2c_address,
    portId: r.port_code,
  }));
}

// Saved map layouts ("Save as Profile" on the Interactive Map), shared by the
// whole organization. `layout` is the canvas snapshot {sensors, shapes, ...}.
export async function readMapProfiles(client, { tenantSlug = null } = {}) {
  const filter = tenantSlug ? 'WHERE t.slug = $1' : '';
  const params = tenantSlug ? [tenantSlug] : [];
  const { rows } = await client.query(`
    SELECT mp.map_profile_id, mp.name, mp.layout, mp.updated_at, t.slug
    FROM map_profiles mp JOIN tenants t ON t.tenant_id = mp.tenant_id
    ${filter}
    ORDER BY mp.name`, params);
  return rows.map((r) => ({
    id: r.map_profile_id, tenantId: r.slug, name: r.name, layout: r.layout,
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
}

// Global settings (migrations 032, 033). driverDelayUs is the driver module's
// turn-off delay used by the PWM duty correction; minOffUs is the shortest
// off-time at which the load still switches fully off, which caps the level.
// The dashboard needs both to show each frequency's range, the command path to
// correct and clamp.
export async function readSettings(client) {
  const { rows } = await client.query(
    "SELECT key, value #>> '{}' AS v FROM settings WHERE key IN ('driver_delay_us', 'min_off_us')");
  const num = (k) => {
    const r = rows.find((x) => x.key === k);
    const n = r ? Number(r.v) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  // Missing or invalid → null; the command builder then refuses PWM.
  return { driverDelayUs: num('driver_delay_us'), minOffUs: num('min_off_us') };
}
// ═══ MIRROR END config-reads ═══

export async function readCommands(client, { tenantSlug = null, deviceId = null } = {}) {
  const where = [];
  const params = [];
  if (tenantSlug) { params.push(tenantSlug); where.push(`t.slug = $${params.length}`); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(Number(process.env.COMMAND_CAP ?? 100));

  const { rows } = await client.query(`
    SELECT c.command_id, c.cid, c.action, c.mode, c.port, c.payload,
           c.status, c.msg, c.created_at, c.acked_at, t.slug, d.node_id
    FROM commands c
    JOIN tenants t ON t.tenant_id = c.tenant_id
    JOIN devices d ON d.device_id = c.device_id
    ${clause}
    ORDER BY c.created_at DESC
    LIMIT $${params.length}`, params);

  const out = rows.map((c) => ({
    id: c.command_id, cid: c.cid, tenantId: c.slug,
    deviceId: deviceKey(c.slug, c.node_id),
    action: c.action, mode: c.mode, port: c.port, payload: c.payload,
    status: c.status, msg: c.msg,
    createdAt: new Date(c.created_at).getTime(),
    ackedAt: c.acked_at ? new Date(c.acked_at).getTime() : null,
  }));
  return deviceId ? out.filter((c) => c.deviceId === deviceId) : out;
}

// Resolve a tenant slug to its uuid — needed to set app.current_tenant, since
// the RLS policies compare against tenant_id, not slug. Runs RLS-exempt on the
// edge; on the cloud tier the serverless wrapper uses a privileged lookup
// before dropping into the tenant-scoped transaction.
export async function resolveTenantUuid(client, slug) {
  if (!slug) return null;
  const { rows } = await client.query(
    'SELECT tenant_id FROM tenants WHERE slug = $1', [slug]);
  return rows[0]?.tenant_id ?? null;
}

// Readings of ONE port over a time range, oldest first, for "Export data".
// ?device=slug:NODE-…&module=0x48&port=A0&since=<ISO>&until=<ISO> (until
// defaults to now). Capped at READINGS_EXPORT_CAP rows; `truncated` says so.
const EXPORT_CAP = Number(process.env.READINGS_EXPORT_CAP ?? 50_000);
export async function readReadings(client, { tenantSlug = null, device, module, port, since, until, limit, offset } = {}) {
  // Two modes. With `limit`: ONE PAGE, newest first, plus the total, for the
  // sensor page's paged history table (since optional). Without: the export,
  // oldest first, capped at EXPORT_CAP.
  const paged = limit != null && limit !== '';
  const nodeId = String(device ?? '').split(':').slice(1).join(':');
  const from = since ? new Date(since) : paged ? new Date(0) : new Date(NaN);
  const to = until ? new Date(until) : new Date();
  if (!nodeId || !module || !port || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    const e = new Error('device, module, port and since (ISO time) are required'); e.status = 400; throw e;
  }
  const lim = paged ? Number(limit) : EXPORT_CAP + 1;
  const off = paged ? Number(offset ?? 0) : 0;
  if (paged && (!Number.isInteger(lim) || lim < 1 || lim > 500 || !Number.isInteger(off) || off < 0)) {
    const e = new Error('limit must be 1..500 and offset a whole number >= 0'); e.status = 400; throw e;
  }
  const params = [nodeId, module, port, from.toISOString(), to.toISOString()];
  let scope = '';
  if (tenantSlug) { params.push(tenantSlug); scope = `AND t.slug = $${params.length}`; }
  const where = `
      FROM readings r
      JOIN ports p   ON p.port_id = r.port_id
      JOIN modules m ON m.module_id = p.module_id
      JOIN devices d ON d.device_id = m.device_id
      JOIN tenants t ON t.tenant_id = d.tenant_id
     WHERE d.node_id = $1 AND m.i2c_address = $2 AND p.port_code = $3
       AND r.ts >= $4 AND r.ts <= $5 ${scope}`;
  const { rows } = await client.query(`
    SELECT r.ts, r.value, r.raw_adc, r.status, r.code, r.n, r.win_ms,
           r.value_min, r.value_max, r.raw_min, r.raw_max, r.origin, r.received_at
    ${where}
     ORDER BY r.ts ${paged ? 'DESC' : 'ASC'}
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, lim, off]);
  const total = paged
    ? Number((await client.query(`SELECT count(*) AS n ${where}`, params)).rows[0].n)
    : null;
  const truncated = !paged && rows.length > EXPORT_CAP;
  const shown = paged ? rows : rows.slice(0, EXPORT_CAP);
  return {
    device, module, port, from: from.toISOString(), to: to.toISOString(),
    ...(paged ? { total, offset: off, limit: lim } : {}),
    count: shown.length, truncated,
    readings: shown.map((r) => ({
      timestamp: new Date(r.ts).toISOString(),
      value: r.value == null ? null : Number(r.value), raw: r.raw_adc == null ? null : Number(r.raw_adc),
      status: r.status, code: r.code, n: r.n, winMs: r.win_ms,
      min: r.value_min == null ? null : Number(r.value_min), max: r.value_max == null ? null : Number(r.value_max),
      rawMin: r.raw_min, rawMax: r.raw_max, source: r.origin,
      receivedAt: r.received_at ? new Date(r.received_at).toISOString() : null,
    })),
  };
}

// ── Actuation history (MIRROR of senseable-api/src/actuations.js) ──────────
// All the logic is the database function actuation_history() (API migration
// 029), so both tiers return identical rows. SECURITY INVOKER: the RLS scope
// set by withTenantScope decides what this org sees.
// ?device=slug:NODE-… &port=3|OUT3 &since=<ISO> &until=<ISO> &limit=<1..5000>
export const ACTUATION_LIMIT = 5000;

function badReq(msg) { const e = new Error(msg); e.status = 400; return e; }

const iso = (t) => (t ? new Date(t).toISOString() : null);
const num = (v) => (v == null ? null : Number(v));

export async function readActuations(client, { device, port, since, until, limit, offset } = {}) {
  const from = since ? new Date(since) : null;
  const to = until ? new Date(until) : null;
  if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
    throw badReq('since and until must be ISO times');
  }
  let portNo = null;
  if (port != null && port !== '') {
    portNo = Number(String(port).replace(/^out/i, ''));
    if (!Number.isInteger(portNo) || portNo < 1 || portNo > 8) throw badReq('port must be 1..8 (or OUT1..OUT8)');
  }
  let lim = 500;
  if (limit != null && limit !== '') {
    lim = Number(limit);
    if (!Number.isInteger(lim) || lim < 1) throw badReq('limit must be a positive integer');
    lim = Math.min(lim, ACTUATION_LIMIT);
  }
  // Paging: `offset` skips the newest rows. The history function itself stops
  // at ACTUATION_LIMIT rows, so pages reach back that far and no further.
  const off = offset == null || offset === '' ? 0 : Number(offset);
  if (!Number.isInteger(off) || off < 0) throw badReq('offset must be a whole number >= 0');

  // A device that is not this org's (or does not exist) must give NO rows,
  // never "all devices": the function treats a NULL device as "every node".
  let deviceId = null;
  if (device) {
    const nodeId = String(device).includes(':') ? String(device).split(':').slice(1).join(':') : String(device);
    const { rows } = await client.query('SELECT device_id FROM devices WHERE node_id = $1', [nodeId]);
    if (!rows.length) return { count: 0, total: 0, offset: off, actuations: [] };
    deviceId = rows[0].device_id;
  }

  const { rows } = await client.query(
    // level_pct (what the operator asked for) and the frequency sent come from
    // the command row itself (migration 032), next to the derived history.
    `SELECT h.*, c.level_pct, (c.payload->>'freq')::smallint AS freq
       FROM actuation_history($1, $2, $3, $4, $5) h
       JOIN commands c ON c.command_id = h.command_id
      ORDER BY h.sent_at DESC, h.cid DESC
      OFFSET $6`,
    [deviceId, portNo, from ? from.toISOString() : null, to ? to.toISOString() : null,
     Math.min(off + lim, ACTUATION_LIMIT), off]);
  // One history row per actuate command (actuation_history's base set), so the
  // total is a plain count over the same filters.
  const { rows: [{ n: total }] } = await client.query(
    `SELECT count(*)::int AS n FROM commands
      WHERE action = 'actuate'
        AND ($1::uuid IS NULL OR device_id = $1) AND ($2::int IS NULL OR port = $2)
        AND created_at >= coalesce($3::timestamptz, '-infinity')
        AND created_at <= coalesce($4::timestamptz, 'infinity')`,
    [deviceId, portNo, from ? from.toISOString() : null, to ? to.toISOString() : null]);

  return {
    count: rows.length, total, offset: off,
    actuations: rows.map((r) => ({
      id: r.command_id,
      cid: r.cid,
      nodeId: r.node_id,
      deviceName: r.device_name,
      output: r.port == null ? null : `OUT${r.port}`,
      actuatorName: r.actuator_name,
      kind: r.kind,                       // 'start' | 'stop'
      mode: r.mode,                       // 'bin' | 'pwm'
      state: r.state,
      duty: r.duty,                       // 0..255 (pwm)
      dutyPct: r.duty_pct,
      levelPct: r.level_pct == null ? null : Number(r.level_pct),   // NULL before the correction (2026-12-02)
      freq: r.freq,
      requestedMs: num(r.requested_ms),   // 0 = hold until the next command
      issuedBy: r.issued_by_name,
      issuedByRole: r.issued_by_role,
      issuedVia: r.issued_via,            // 'cloud' | 'edge' | 'system'
      sentAt: iso(r.sent_at),
      deliveredAt: iso(r.delivered_at),
      startedAt: iso(r.started_at),
      endedAt: iso(r.ended_at),
      ackStatus: r.ack_status,
      ackMessage: r.ack_msg,
      result: r.result,
      complete: r.complete,               // true | false | null (still unknown)
      ranMs: num(r.ran_ms),
      ranSource: r.ran_source,            // 'node clock' | 'ack arrival' | 'so far'
      endedByCid: r.ended_by_cid,
    })),
  };
}
