// Formatting for the actuation history (components/ActuationHistory.jsx).
// Separate file so the component module exports only a component (fast refresh)
// and so these can be tested on their own (actuationFormat.test.mjs).
export function fmtDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 1)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} m ${String(Math.round(s % 60)).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`;
}

export function fmtStrength(r) {
  if (r.kind === 'stop') return 'OFF';
  if (r.mode === 'pwm') {
    // Since the PWM correction (2026-12-02) the operator sets the level at the
    // load; the count sent differs from it by design. Older rows were sent
    // uncorrected and only have the raw count.
    if (r.levelPct != null) return `PWM ${r.levelPct}%${r.freq ? ` @ ${r.freq} Hz` : ''} (sent ${r.duty ?? '?'}/255)`;
    return `PWM ${r.duty ?? '?'}/255 (uncorrected)`;
  }
  return 'ON (binary)';
}


export const CSV_COLUMNS = [
  ['sentAt', 'Sent'], ['nodeId', 'Node'], ['deviceName', 'Device'], ['output', 'Output'],
  ['actuatorName', 'Actuator'], ['kind', 'Action'], ['mode', 'Mode'], ['state', 'State'],
  ['levelPct', 'Output level % (requested)'], ['freq', 'Frequency (Hz)'], ['duty', 'Duty sent (0-255)'],
  ['requestedMs', 'Requested (ms, 0 = hold)'],
  ['ranMs', 'Ran (ms)'], ['ranSource', 'Ran measured by'], ['result', 'Result'], ['complete', 'Complete'],
  ['issuedBy', 'Issued by'], ['issuedByRole', 'Role'], ['issuedVia', 'Via'],
  ['deliveredAt', 'Delivered to broker'], ['startedAt', 'Output on (ack)'], ['endedAt', 'Output off (ack)'],
  ['ackStatus', 'Last ack'], ['ackMessage', 'Ack message'], ['cid', 'Command id'], ['endedByCid', 'Ended by command'],
];

export function toCsv(rows) {
  const cell = (v) => {
    if (v == null) return '';
    const s = String(v);
    // Quote anything with a delimiter, quote or newline; neutralise a leading
    // formula character so a spreadsheet never executes a cell.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [CSV_COLUMNS.map(([, h]) => cell(h)).join(','),
    ...rows.map((r) => CSV_COLUMNS.map(([k]) => cell(r[k])).join(','))].join('\r\n');
}

