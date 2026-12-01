// A port's status is derived from its current reading relative to its own
// range/safe thresholds, never stored as independent truth.
//   outside the physical range → Fault
//   inside range, outside safe band → Warning
//   inside the safe band → Normal
// Offline / Disabled / node status codes are server verdicts (see App.jsx
// mergeTelemetry); this only decides Normal/Warning/Fault from a value.
export function computeSensorStatus(value, rangeMin, rangeMax, safeMin, safeMax) {
  if (value < rangeMin || value > rangeMax) return 'Fault';
  if (value < safeMin || value > safeMax) return 'Warning';
  return 'Normal';
}
