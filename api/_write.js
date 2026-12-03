// api/_write.js ─────────────────────────────────────────────────────────────
// Tenant-scoped MUTATIONS for the cloud tier.
//
// Until cloud-first this file did not exist and could not have: the edge server
// was authoritative, the cloud was a read replica, and every write went to the
// LAN. Cloud-first inverts that. The dashboard is now served from Vercel and
// must be usable from anywhere, so configuration writes land in Supabase and the
// edge picks them up through the sync worker's downward pass.
//
// THREE RULES THIS FILE FOLLOWS
//
// 1. SAME ISOLATION AS THE READS. Every mutation runs through withTenantScope(),
//    which is resolve_tenant() plus a transaction-local app.current_tenant. A
//    bug in a handler physically cannot write into another tenant's rows,
//    because RLS enforces it in the database rather than here. Nothing in this
//    file needs the owner role, and it must never be given one.
//
// 2. IDENTITY IS DERIVED, NOT GENERATED. The derive_pk() triggers from migration
//    009 mean a formula created here gets the same uuid the edge would have
//    given it. That is what lets a row created in the cloud and the "same" row
//    created on the edge during an outage merge instead of duplicating.
//
// 3. COMMANDS ARE RECORDED, THEN PUBLISHED FROM HERE. POST /commands writes the
//    row to the `commands` outbox and then publishes it straight to the cloud
//    broker with a one-shot connection (_mqtt.js) — no on-site server involved.
//    If that publish fails, published_at stays NULL and the cloud bridge
//    (Lambda) delivers it on its next run. The edge dispatches only during a
//    local failover. The response is the same {cid, published} shape the edge
//    returns; published:false means "accepted, delivery pending".

import { withTenantScope, callerMember } from './_db.js';
import { buildCommand, parsePortNumber, cmdTopic, pwmLevel } from './_commands.js';
import { publishOnce } from './_mqtt.js';
import { staleWindowMs, readSettings } from './_read.js';

const bad = (status, message) => Object.assign(new Error(message), { status });

// The frontend's device id is `${slug}:${nodeId}`; the database stores node_id.
const nodeIdOf = (deviceId) => String(deviceId ?? '').split(':').slice(1).join(':');

// ═══ MIRROR BEGIN config-writes-1 ═══ byte-identical copy in SENSEable-API src/config.js;
// scripts/drift-check.mjs fails if the two differ. Edit both or neither.
// ── Notifications ───────────────────────────────────────────────────────────

export const markAllNotificationsRead = async (client) => {
  await client.query('UPDATE notifications SET is_read = true WHERE NOT is_read');
  return { ok: true, unread: 0 };
};

export const markNotificationRead = async (client, { id }) => {
  const { rowCount } = await client.query(
    'UPDATE notifications SET is_read = true WHERE notification_id = $1', [id]);
  if (!rowCount) throw bad(404, 'not found');
  return { ok: true };
};

// Several notifications at once: { ids: [...], action: 'read' | 'delete' }.
// Delete marks the row (deleted_at) rather than removing it, so the sync worker
// can carry the deletion to the other tier; reads skip marked rows.
export const updateNotifications = async (client, { body }) => {
  const { ids, action } = body ?? {};
  if (!Array.isArray(ids) || !ids.length || ids.length > 5000
      || !ids.every((i) => Number.isSafeInteger(Number(i)) && Number(i) > 0)) {
    throw bad(400, 'ids must be a list of notification ids');
  }
  const sql = action === 'read'
    ? 'UPDATE notifications SET is_read = true WHERE notification_id = ANY($1::bigint[]) AND NOT is_read'
    : action === 'delete'
      ? 'UPDATE notifications SET deleted_at = now(), is_read = true WHERE notification_id = ANY($1::bigint[]) AND deleted_at IS NULL'
      : null;
  if (!sql) throw bad(400, "action must be 'read' or 'delete'");
  const { rowCount } = await client.query(sql, [ids.map(Number)]);
  return { ok: true, changed: rowCount };
};

// ── Calibration formulas ────────────────────────────────────────────────────

// How the formula was obtained (API migration 021). Only known fields are kept,
// numbers are checked, and the time is the server's, so the record can be
// trusted as an audit trail. null = typed in by hand / older client.
const CAL_METHODS = new Set(['unguided', '1-point', '2-point', 'preset', 'custom']);
function cleanCalibration(c) {
  if (c == null) return null;
  if (typeof c !== 'object' || !CAL_METHODS.has(c.method)) throw bad(400, 'calibration.method is invalid');
  const num = (v) => (v == null || v === '' ? null : Number(v));
  const points = (Array.isArray(c.points) ? c.points : []).slice(0, 100).map((p) => ({
    unit: num(p?.unit), raw_adc: num(p?.raw_adc), millivolts: num(p?.millivolts),
  }));
  if (points.some((p) => [p.unit, p.raw_adc, p.millivolts].some((v) => v !== null && !Number.isFinite(v)))) {
    throw bad(400, 'calibration points must be numbers');
  }
  const r2 = num(c.r2);
  return {
    method: c.method,
    rig_id: typeof c.rig_id === 'string' && c.rig_id ? c.rig_id.slice(0, 64) : null,
    points,
    r2: Number.isFinite(r2) ? r2 : null,
    calibrated_at: new Date().toISOString(),
  };
}

export const createFormula = async (client, { tenantSlug, body }) => {
  const { label, formula } = body ?? {};
  if (!label || !formula) throw bad(400, 'label and formula required');
  const calibration = cleanCalibration(body?.calibration);

  const { rows } = await client.query(
    `SELECT tenant_id FROM tenants WHERE slug = $1`, [tenantSlug]);
  const tenantId = rows[0]?.tenant_id;
  if (!tenantId) throw bad(404, `unknown tenant '${tenantSlug}'`);

  // ON CONFLICT rather than a plain insert: the edge may already have created
  // this exact formula during an outage and replicated it up. Same label in the
  // same tenant is the same formula, and derive_pk() gives both the same id.
  const { rows: out } = await client.query(
    `INSERT INTO calibration_formulas (tenant_id, label, expression, calibration)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (tenant_id, label) DO UPDATE
       SET expression = EXCLUDED.expression, calibration = EXCLUDED.calibration
     RETURNING formula_id, label, expression, calibration`,
    [tenantId, label, formula, calibration ? JSON.stringify(calibration) : null]);

  return { id: out[0].formula_id, tenantId: tenantSlug,
           label: out[0].label, formula: out[0].expression, calibration: out[0].calibration };
};

// ports.formula_id is ON DELETE SET NULL, so the database clears the formula
// from every channel it was assigned to. No second statement needed, and no way
// for a channel to end up pointing at a formula that no longer exists.
export const deleteFormula = async (client, { id }) => {
  const { rowCount } = await client.query(
    'DELETE FROM calibration_formulas WHERE formula_id = $1', [id]);
  return { ok: true, removed: rowCount };
};

// ── Calibration formula of one port ──────────────────────────────────────────
// The port is addressed through its device (deviceId = "slug:nodeId"), like the
// edge's PUT /devices/:d/modules/:m/ports/:p/formula. A board address alone is
// not unique — every ADS1115 defaults to 0x48 — and the old address-only route
// assigned the formula to whichever node the database returned first.
export const assignPortFormula = async (client, { deviceId, moduleId, portId, body }) => {
  const label = body?.formulaLabel ?? null;

  const { rows: portRows } = await client.query(
    `SELECT p.port_id FROM ports p
       JOIN modules m ON m.module_id = p.module_id
       JOIN devices d ON d.device_id = m.device_id
      WHERE d.node_id = $1 AND lower(m.i2c_address) = lower($2) AND p.port_code = $3`,
    [nodeIdOf(deviceId), moduleId, portId]);
  if (!portRows.length) throw bad(404, `unknown channel ${moduleId}/${portId} on ${deviceId}`);

  let formulaId = null;
  if (label) {
    // RLS confines this to the caller's tenant, so a same-named formula in
    // another organization can never be picked.
    const { rows } = await client.query(
      'SELECT formula_id FROM calibration_formulas WHERE label = $1', [label]);
    if (!rows.length) throw bad(404, `unknown formula '${label}'`);
    formulaId = rows[0].formula_id;
  }

  // cal_type flips with the assignment: 'expr' evaluates the formula, 'linear'
  // falls back to the stored slope/offset. Leaving it stale would keep the
  // ingest pipeline on the old conversion after the operator changed it.
  await client.query(
    `UPDATE ports SET formula_id = $2, cal_type = $3 WHERE port_id = $1`,
    [portRows[0].port_id, formulaId, formulaId ? 'expr' : 'linear']);

  return { ok: true, formulaLabel: formulaId ? label : null };
};

// ── Interactive map ─────────────────────────────────────────────────────────

export const saveMapSensors = async (client, { body }) => {
  if (!Array.isArray(body)) throw bad(400, 'expected an array');

  // Replace-then-insert inside ONE transaction (withTenantScope wraps it), so a
  // failure halfway cannot leave the map empty. RLS confines the DELETE to the
  // caller's tenant, which is why it needs no explicit tenant predicate.
  await client.query('DELETE FROM map_sensors');

  for (const s of body) {
    const { rows } = await client.query(
      `SELECT p.port_id, p.tenant_id
         FROM ports p
         JOIN modules m ON m.module_id = p.module_id
         JOIN devices d ON d.device_id = m.device_id
        WHERE d.node_id = $1 AND lower(m.i2c_address) = lower($2) AND p.port_code = $3`,
      [nodeIdOf(s.deviceId), s.moduleId, s.portId]);
    if (!rows.length) continue;              // stale reference to removed hardware
    await client.query(
      `INSERT INTO map_sensors (tenant_id, port_id, x, y) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, port_id) DO UPDATE SET x = EXCLUDED.x, y = EXCLUDED.y`,
      [rows[0].tenant_id, rows[0].port_id, s.x, s.y]);
  }

  const { rows } = await client.query(
    `SELECT d.node_id, m.i2c_address, p.port_code, ms.x, ms.y
       FROM map_sensors ms
       JOIN ports p   ON p.port_id = ms.port_id
       JOIN modules m ON m.module_id = p.module_id
       JOIN devices d ON d.device_id = m.device_id
       JOIN tenants t ON t.tenant_id = ms.tenant_id
      ORDER BY d.node_id, m.i2c_address, p.port_index`);
  return rows.map((r, i) => ({
    id: `map-${i}`, deviceId: r.node_id, moduleId: r.i2c_address,
    portId: r.port_code, x: r.x, y: r.y,
  }));
};

// Saved map layouts. One per (organization, name): saving under an existing
// name replaces it, which is what "Save as Profile" with the same name means.
const MAP_PROFILE_MAX_BYTES = 1_000_000;
export const saveMapProfile = async (client, { tenantSlug, body }) => {
  const name = String(body?.name ?? '').trim().slice(0, 120);
  const layout = body?.layout;
  if (!name) throw bad(400, 'profile name required');
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)
      || (layout.sensors != null && !Array.isArray(layout.sensors))
      || (layout.shapes != null && !Array.isArray(layout.shapes))) {
    throw bad(400, 'layout must be an object with sensors/shapes arrays');
  }
  const json = JSON.stringify(layout);
  if (json.length > MAP_PROFILE_MAX_BYTES) throw bad(413, 'map layout is too large to save');
  const { rows } = await client.query(
    `INSERT INTO map_profiles (tenant_id, name, layout)
     VALUES ((SELECT tenant_id FROM tenants WHERE slug = $1), $2, $3::jsonb)
     ON CONFLICT (tenant_id, name) DO UPDATE SET layout = EXCLUDED.layout
     RETURNING map_profile_id, name, layout, updated_at`,
    [tenantSlug, name, json]);
  return { id: rows[0].map_profile_id, tenantId: tenantSlug, name: rows[0].name,
           layout: rows[0].layout, updatedAt: new Date(rows[0].updated_at).toISOString() };
};

export const deleteMapProfile = async (client, { id }) => {
  const { rowCount } = await client.query(
    'DELETE FROM map_profiles WHERE map_profile_id::text = $1', [String(id)]);
  if (!rowCount) throw bad(404, 'map profile not found');
  return { ok: true };
};
// ═══ MIRROR END config-writes-1 ═══

// ── Renames and inventory edits ─────────────────────────────────────────────
// `configured = true` is what distinguishes a name a human chose from the
// generated placeholder provisioning assigned, so it is set on every rename.

export const renameDevice = async (client, { deviceId, body }) => {
  const name = String(body?.name ?? '').trim();
  if (!name) throw bad(400, 'name required');
  const { rowCount } = await client.query(
    'UPDATE devices SET name = $2, configured = true WHERE node_id = $1',
    [nodeIdOf(deviceId), name]);
  if (!rowCount) throw bad(404, 'device not found');
  return { ok: true, name };
};

export const renameModule = async (client, { deviceId, moduleId, body }) => {
  const name = String(body?.name ?? '').trim();
  if (!name) throw bad(400, 'name required');
  const { rowCount } = await client.query(
    `UPDATE modules SET name = $3, configured = true
       WHERE lower(i2c_address) = lower($2)
         AND device_id = (SELECT device_id FROM devices WHERE node_id = $1)`,
    [nodeIdOf(deviceId), moduleId, name]);
  if (!rowCount) throw bad(404, 'module not found');
  return { ok: true, name };
};

// ═══ MIRROR BEGIN config-writes-2 ═══ byte-identical copy in SENSEable-API src/config.js;
// scripts/drift-check.mjs fails if the two differ. Edit both or neither.
// ── Sensor metadata (Edit Sensor) ───────────────────────────────────────────
// Label, unit, range and safe band of one port. The same rules as the Edit
// Sensor form, checked again here: the browser is not a trust boundary.
function sensorConfig(body) {
  const label = String(body?.label ?? '').trim();
  const unit = String(body?.unit ?? '').trim();
  const [rangeMin, rangeMax, safeMin, safeMax] =
    ['rangeMin', 'rangeMax', 'safeMin', 'safeMax'].map((k) => Number(body?.[k]));
  if (!label || !unit) throw bad(400, 'label and unit are required');
  if (![rangeMin, rangeMax, safeMin, safeMax].every(Number.isFinite)) throw bad(400, 'range and safe values must be numbers');
  if (rangeMin >= rangeMax) throw bad(400, 'range min must be less than range max');
  if (safeMin > safeMax || safeMin < rangeMin || safeMax > rangeMax) {
    throw bad(400, 'safe range must fall within the overall range');
  }
  return { label, unit, rangeMin, rangeMax, safeMin, safeMax };
}

export const updatePortConfig = async (client, { deviceId, moduleId, portId, body }) => {
  const c = sensorConfig(body);
  const { rowCount } = await client.query(
    `UPDATE ports p SET label = $4, unit = $5, range_min = $6, range_max = $7,
                        safe_min = $8, safe_max = $9, configured = true
       FROM modules m, devices d
      WHERE m.module_id = p.module_id AND d.device_id = m.device_id
        AND d.node_id = $1 AND lower(m.i2c_address) = lower($2) AND p.port_code = $3`,
    [nodeIdOf(deviceId), moduleId, portId, c.label, c.unit, c.rangeMin, c.rangeMax, c.safeMin, c.safeMax]);
  if (!rowCount) throw bad(404, 'channel not found');
  return { ok: true, ...c };
};

// ── Sensor profiles (named presets for Edit Sensor) ─────────────────────────
// One per (organization, name): saving under an existing name replaces it.
export const createSensorProfile = async (client, { tenantSlug, body }) => {
  const name = String(body?.name ?? '').trim();
  if (!name) throw bad(400, 'profile name required');
  const c = sensorConfig(body);
  const { rows } = await client.query(
    `INSERT INTO sensor_profiles (tenant_id, name, label, unit, range_min, range_max, safe_min, safe_max)
     VALUES ((SELECT tenant_id FROM tenants WHERE slug = $1), $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (tenant_id, name) DO UPDATE SET
       label = EXCLUDED.label, unit = EXCLUDED.unit, range_min = EXCLUDED.range_min,
       range_max = EXCLUDED.range_max, safe_min = EXCLUDED.safe_min, safe_max = EXCLUDED.safe_max
     RETURNING profile_id`,
    [tenantSlug, name, c.label, c.unit, c.rangeMin, c.rangeMax, c.safeMin, c.safeMax]);
  return { id: rows[0].profile_id, tenantId: tenantSlug, name, ...c };
};

export const deleteSensorProfile = async (client, { id }) => {
  const { rowCount } = await client.query(
    'DELETE FROM sensor_profiles WHERE profile_id::text = $1', [String(id)]);
  if (!rowCount) throw bad(404, 'profile not found');
  return { ok: true };
};
// ═══ MIRROR END config-writes-2 ═══

export const renameActuator = async (client, { deviceId, actuatorId, body }) => {
  const name = String(body?.name ?? '').trim();
  if (!name) throw bad(400, 'name required');
  const { rowCount } = await client.query(
    `UPDATE actuators SET name = $3
       WHERE actuator_code = $2
         AND device_id = (SELECT device_id FROM devices WHERE node_id = $1)`,
    [nodeIdOf(deviceId), actuatorId, name]);
  if (!rowCount) throw bad(404, 'actuator not found');
  return { ok: true, name };
};

// Enabling or disabling a channel is BOTH a database fact and a hardware
// instruction. This tier can only do the first half; the command outbox carries
// the second half to the node through the edge dispatcher.
export const setPortEnabled = async (client, { deviceId, moduleId, portId, body }) => {
  const enabled = body?.enabled !== false;
  const { rows: found } = await client.query(
    `SELECT p.port_id, p.formula_id FROM ports p
       JOIN modules m ON m.module_id = p.module_id
       JOIN devices d ON d.device_id = m.device_id
      WHERE d.node_id = $1 AND lower(m.i2c_address) = lower($2) AND p.port_code = $3
      FOR UPDATE OF p`,
    [nodeIdOf(deviceId), moduleId, portId]);
  if (!found.length) throw bad(404, 'channel not found');
  // Switching a channel ON requires a calibration formula, as on the edge
  // (SENSEable-API store.setPortEnabled): an uncalibrated channel shows raw
  // counts, and an empty input's counts look like a reading.
  if (enabled && !found[0].formula_id) {
    throw bad(409, `${portId} has no calibration formula — assign one on the Calibration page, then enable it`);
  }
  const { rows } = await client.query(
    `UPDATE ports SET enabled = $2,
            disabled_reason = CASE WHEN $2 THEN NULL ELSE $3 END,
            disabled_at     = CASE WHEN $2 THEN NULL ELSE now() END
      WHERE port_id = $1
     RETURNING port_id, tenant_id, port_index`,
    [found[0].port_id, enabled, body?.reason ?? null]);

  // The wire action is directional: sensor_port_up / sensor_port_down, not a
  // single action with a state field. The database CHECK enforces the frozen
  // vocabulary, so getting this wrong fails loudly at insert rather than
  // silently sending the node something it will reject.
  //
  // `chip` is the board's bus index, NOT its I2C address string. The address is
  // what the dashboard shows and what identifies the row; the firmware addresses
  // boards by position on the bus.
  const chip = Math.max(0, parseInt(moduleId, 16) - 0x48);
  // A sensor channel is addressed by chip + ch in the payload; commands.port
  // (the ACTUATOR output column) stays NULL because the built envelope has no
  // `port` — exactly as the edge tier records it.
  const command = await queueCommand(client, {
    deviceId,
    action: enabled ? 'sensor_port_up' : 'sensor_port_down',
    params: { chip, ch: rows[0].port_index },
  });
  return { ok: true, enabled, command };
};

// Deletes stay guarded the same way the edge guards them: hardware that is still
// reporting must not be removable, or it reappears on the next packet and the
// operator is left wondering whether the delete worked.
// Same per-node window the read side uses, so the button the dashboard offers
// and the check here agree: a node on a long interval is still "reporting"
// between rows.
const assertStale = async (client, sql, params, what) => {
  const { rows } = await client.query(sql, params);
  if (!rows.length) throw bad(404, `${what} not found`);
  const seen = rows[0].last_seen ? new Date(rows[0].last_seen).getTime() : 0;
  if (Date.now() - seen <= staleWindowMs(rows[0].tlm_interval_ms)) {
    throw bad(409, `${what} is still reporting — it can only be removed once offline`);
  }
  return rows[0];
};

export const removeDevice = async (client, { deviceId }) => {
  const row = await assertStale(client,
    'SELECT device_id, last_seen, tlm_interval_ms FROM devices WHERE node_id = $1',
    [nodeIdOf(deviceId)], 'device');
  await client.query('DELETE FROM devices WHERE device_id = $1', [row.device_id]);
  return { ok: true, removed: 1 };
};

export const removeModule = async (client, { deviceId, moduleId }) => {
  const row = await assertStale(client,
    `SELECT m.module_id, m.last_seen, d.tlm_interval_ms FROM modules m
       JOIN devices d ON d.device_id = m.device_id
      WHERE d.node_id = $1 AND lower(m.i2c_address) = lower($2)`,
    [nodeIdOf(deviceId), moduleId], 'board');
  await client.query('DELETE FROM modules WHERE module_id = $1', [row.module_id]);
  return { ok: true, removed: 1 };
};

export const removePort = async (client, { deviceId, moduleId, portId }) => {
  const row = await assertStale(client,
    `SELECT p.port_id, p.last_seen, d.tlm_interval_ms FROM ports p
       JOIN modules m ON m.module_id = p.module_id
       JOIN devices d ON d.device_id = m.device_id
      WHERE d.node_id = $1 AND lower(m.i2c_address) = lower($2) AND p.port_code = $3`,
    [nodeIdOf(deviceId), moduleId, portId], 'channel');
  await client.query('DELETE FROM ports WHERE port_id = $1', [row.port_id]);
  return { ok: true, removed: 1 };
};

// ── Command outbox ──────────────────────────────────────────────────────────
// The downlink half of cloud-first. Nothing here touches a broker; the row is
// the message, and the edge dispatcher is the transport.

/**
 * Build the frozen-schema envelope and write it to the outbox.
 *
 * The stored payload is the COMPLETE envelope, built by the same builder the
 * edge uses (_commands.js), because the edge dispatcher publishes it verbatim
 * and never rebuilds it. This used to spread the raw request body instead, so a
 * dashboard actuate was stored as { actuatorId: "out3", ts: <ms> } with no
 * `port` — a command the firmware cannot route — and every cloud-issued
 * actuation was silently ignored.
 *
 * `params` must already be the branch fields only (see pickParams); tid and nid
 * come from the database here and can never be supplied by the caller.
 */
export async function queueCommand(client, { deviceId, action, params = {}, issuer = {} }) {
  // RLS-scoped: only this tenant's devices are visible, so a verified caller
  // can only ever queue against its own hardware.
  const { rows } = await client.query(
    `SELECT d.device_id, d.tenant_id, t.mqtt_tid, d.wire_tid
       FROM devices d JOIN tenants t ON t.tenant_id = d.tenant_id
      WHERE d.node_id = $1`, [nodeIdOf(deviceId)]);
  if (!rows.length) throw bad(404, `unknown device '${deviceId}'`);

  // A PWM actuate is built from the operator's level, the driver delay and the
  // minimum off-time (PWM duty correction and cap). Both always come from the
  // settings table, never from the request.
  const pwm = action === 'actuate' && String(params.mode ?? '').toLowerCase() === 'pwm';
  const settings = pwm ? await readSettings(client) : null;
  const built = pwm ? { ...params, ...settings } : params;
  let envelope;
  try {
    envelope = buildCommand(action, { tid: rows[0].mqtt_tid, nid: nodeIdOf(deviceId) }, built);
  } catch (e) {
    throw bad(400, e.message);
  }
  // The level actually sent: the operator's, clamped to the usable range.
  const levelPct = pwm ? pwmLevel(Number(params.level), envelope.freq, settings.driverDelayUs, settings.minOffUs) : null;

  await client.query(
    `INSERT INTO commands (tenant_id, device_id, cid, action, mode, port, payload, status,
                           issued_by_name, issued_by_role, issued_via, level_pct)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11)`,
    [rows[0].tenant_id, rows[0].device_id, envelope.cid, action,
     envelope.mode ?? null, envelope.port ?? null, JSON.stringify(envelope),
     // Who sent it (actuation history, API migration 029). From the verified
     // session, never from the request body.
     issuer.name ? String(issuer.name).slice(0, 120) : null,
     issuer.role ? String(issuer.role).slice(0, 40) : null,
     issuer.via ?? 'cloud', levelPct]);

  // Cloud-first delivery: put it on the cloud broker NOW, from here. The row is
  // the record and the fallback; publishing is the delivery. Only a broker
  // acknowledgement stamps published_at, so a failed publish leaves the row for
  // the cloud bridge's dispatcher to retry — never lost, never sent twice.
  //
  // The topic is the node's OWN tid — the firmware builds its command topic from
  // the tenant id in its NVS and never reads the tid inside the payload. For a
  // node PINNED to another tenant (node_tenant_assignments) that differs from
  // the tenant's mqtt_tid; devices.wire_tid (migration 018) is the tid the
  // ingesting tier last saw it publish under. A pinned node that hasn't been
  // heard from yet has no known topic: publishing to the tenant's tid would
  // reach nobody yet stamp the row as sent, so that one case is left to the
  // bridge, which learns the tid from the node's next packet.
  // ponytail: the publish runs inside the request's transaction; if the COMMIT
  // then failed, the node would act on a command with no row. Commit first and
  // publish after if that ever shows up in practice.
  const nid = nodeIdOf(deviceId);
  let topicTid = rows[0].wire_tid;
  if (!topicTid) {
    // node_is_pinned(): the app role may not read node_tenant_assignments
    // itself (API migrations 027/028).
    const { rows: [pin] } = await client.query('SELECT node_is_pinned($1) AS pinned', [nid]);
    topicTid = pin.pinned ? null : envelope.tid;
  }
  let published = false;
  if (topicTid) {
    published = await publishOnce(cmdTopic(topicTid, nid), envelope);
    if (published) {
      await client.query('UPDATE commands SET published_at = now() WHERE cid = $1', [envelope.cid]);
    }
  }

  // published:false means "accepted, delivery pending" — the bridge will send
  // it. The dashboard already renders that state.
  return { cid: envelope.cid, published, action, queued: true, envelope, levelPct };
}

// Branch fields a caller may supply. Everything else in the body — notably
// t, v, tid, nid, cid, ts — is dropped, so the envelope's identity and
// addressing always come from the server. buildCommand spreads params over its
// context, so passing the raw body would let a caller overwrite them.
const COMMAND_FIELDS = ['port', 'mode', 'state', 'duty', 'level', 'dur', 'freq', 'busId', 'chip', 'ch', 'ms'];
const pickParams = (body) =>
  Object.fromEntries(COMMAND_FIELDS.filter((k) => body[k] != null).map((k) => [k, body[k]]));

export const postCommand = async (client, { body, caller }) => {
  const { deviceId, action, actuatorId } = body ?? {};
  if (!deviceId || !action) throw bad(400, 'deviceId and action required');
  const params = pickParams(body ?? {});

  // The dashboard addresses an output by its actuator id ('out3'); the wire
  // needs the output number. Resolve it from the database exactly as the edge's
  // POST /commands does from its cache.
  let actuatorCode = null;
  if (action === 'actuate') {
    const { rows } = await client.query(
      `SELECT a.actuator_code, a.port
         FROM actuators a JOIN devices d ON d.device_id = a.device_id
        WHERE d.node_id = $1
          AND (a.actuator_code = $2 OR ($2 IS NULL AND upper(a.port) = upper($3)))`,
      [nodeIdOf(deviceId), actuatorId ?? null,
       params.port != null ? `OUT${parsePortNumber(params.port)}` : null]);
    if (!rows.length) throw bad(404, `unknown actuator '${actuatorId ?? params.port}'`);
    actuatorCode = rows[0].actuator_code;
    params.port = rows[0].port;
  }

  const result = await queueCommand(client, {
    deviceId, action, params,
    issuer: { name: caller?.name, role: caller?.role, via: 'cloud' },
  });

  // Optimistic state, mirroring the edge's applyActuatorCommand(): the output
  // reads 'pending' from the moment the command is accepted. Besides matching
  // the edge's behaviour, this is what lets every other dashboard grey out
  // Start while the command is in flight (the cross-operator lockout) — they
  // see last_ack='pending' on their next read.
  if (action === 'actuate') {
    const e = result.envelope;
    await client.query(
      `UPDATE actuators a
          SET mode = $3::actuator_mode,
              state = $4,
              duty = CASE WHEN $3::actuator_mode = 'pwm' THEN $5 ELSE a.duty END,
              -- keep the current freq unless this PWM command set a new one
              freq = CASE WHEN $3::actuator_mode = 'pwm' AND $7::smallint IS NOT NULL THEN $7::smallint ELSE a.freq END,
              -- the level the operator asked for; the card shows it while the
              -- node's reported duty still matches it
              level_pct = CASE WHEN $3::actuator_mode = 'pwm' THEN $8::numeric ELSE NULL END,
              dur = $6,
              last_ack = 'pending',
              last_ack_msg = NULL,          -- a fresh command clears the old ack text
              updated_at = now()
         FROM devices d
        WHERE d.device_id = a.device_id AND d.node_id = $1 AND a.actuator_code = $2`,
      [nodeIdOf(deviceId), actuatorCode, e.mode,
       e.mode === 'bin' ? e.state : (e.duty > 0 && e.state !== 0 ? 1 : 0),
       e.duty ?? null, e.dur, e.freq ?? null, result.levelPct ?? null]);
  }
  return { ok: true, ...result };
};

// ── Linear fit ──────────────────────────────────────────────────────────────
// Pure arithmetic, no database. Duplicated from the edge's calibration.js rather
// than imported because the two tiers are separate deployments; it is twelve
// lines of least-squares and it has no state to drift.
export const fitLinear = async (_client, { body }) => {
  const pts = (body?.points ?? [])
    .map((p) => ({ raw: Number(p.raw), value: Number(p.value) }))
    .filter((p) => Number.isFinite(p.raw) && Number.isFinite(p.value));
  if (pts.length < 2) throw bad(400, 'need >= 2 valid {raw,value} points');

  const n = pts.length;
  const sx = pts.reduce((a, p) => a + p.raw, 0);
  const sy = pts.reduce((a, p) => a + p.value, 0);
  const sxx = pts.reduce((a, p) => a + p.raw * p.raw, 0);
  const sxy = pts.reduce((a, p) => a + p.raw * p.value, 0);
  const denom = n * sxx - sx * sx;
  if (!denom) throw bad(400, 'all points share one raw value — slope is undefined');

  const slope = (n * sxy - sx * sy) / denom;
  const offset = (sy - slope * sx) / n;
  const mean = sy / n;
  const ssTot = pts.reduce((a, p) => a + (p.value - mean) ** 2, 0);
  const ssRes = pts.reduce((a, p) => a + (p.value - (slope * p.raw + offset)) ** 2, 0);
  const r2 = ssTot === 0 ? 1 : 1 - ssRes / ssTot;

  return { slope, offset, r2, points: n };
};

/**
 * Wrap a mutation into a Vercel handler. Mirrors readHandler(), minus the cache
 * header: a mutation response must never be cached by the CDN.
 */
export function writeHandler(fn, { methods = ['POST'], designerOnly = false } = {}) {
  return async function handler(req, res) {
    if (!methods.includes(req.method)) {
      res.setHeader('Allow', methods.join(', '));
      return res.status(405).json({ error: `method not allowed — expected ${methods.join('/')}` });
    }
    try {
      // The tenant comes from the VERIFIED session, never from the header alone:
      // this endpoint actuates physical hardware, and a bare x-tenant-id let any
      // caller act as any organisation.
      const caller = await callerMember(req, { designerOnly });
      const slug = caller.slug;
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body ?? {});
      const data = await withTenantScope(slug, (client) =>
        fn(client, { ...req.query, tenantSlug: slug, body, req, caller }));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(req.method === 'POST' ? 201 : 200).json(data);
    } catch (err) {
      const status = err.status ?? 500;
      if (status >= 500) console.error('[write]', err);
      return res.status(status).json({ error: err.message ?? 'write failed' });
    }
  };
}
