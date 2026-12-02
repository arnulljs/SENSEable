// Control page helpers. The server validates and builds every command
// (api/_commands.js, SENSEable-API src/commands.js); these keep the form honest
// and explain the limits before anything is sent.

// ── PWM duty correction (guide 2026-12-02) ───────────────────────────────────
// The driver module keeps a load on for driverDelayUs (the settings table, 327
// by default) after the ESP32 turns it off, adding delay × freq percentage
// points at the load. Operators set the OUTPUT LEVEL at the load; the server
// sends a count reduced by that error. Same formulas as pwmDutyCount() in the
// command builder: SENSEable-API scripts/test-pwm-correction.mjs checks both
// against the guide's vectors.
export const DUTY_STEP_PCT = 100 / 256;

// Tested frequencies (guide 4.3). 100 Hz is the default.
export const PWM_PRESETS = [10, 20, 50, 75, 100, 150, 200, 300, 500, 1000];
export const PWM_DEFAULT_FREQ = 100;

export const pwmOffsetPct = (freq, delayUs) => delayUs * freq / 10000;
export const pwmFloorPct = (freq, delayUs) => pwmOffsetPct(freq, delayUs) + DUTY_STEP_PCT;
export const pwmTopPct = (freq, delayUs) => 100 - pwmOffsetPct(freq, delayUs);

// Display rounding (guide 4.3): the floor rounds UP and the top rounds DOWN to
// one decimal, so every value the form offers is one the server accepts.
export const floorDisplay = (freq, delayUs) => Math.ceil(pwmFloorPct(freq, delayUs) * 10 - 1e-9) / 10;
export const topDisplay = (freq, delayUs) => Math.floor(pwmTopPct(freq, delayUs) * 10 + 1e-9) / 10;

// Target % → the count the server will send (for comparing with what the node
// reports). Below the floor → null (the server refuses those).
export function pwmDutyCount(targetPct, freq, delayUs) {
  if (targetPct <= 0) return 0;
  if (targetPct >= 100) return 255;
  if (targetPct < pwmFloorPct(freq, delayUs)) return null;
  const n = Math.floor((targetPct - pwmOffsetPct(freq, delayUs)) * 256 / 100 + 0.5);
  return Math.min(254, Math.max(1, n));
}

// What a node-reported duty means at the load (guide 3.6): the count's share
// of the cycle plus the driver's extra on-time at that frequency. 0 and 255
// are off and steady on, with no switching and so no offset.
export function levelFromReport(duty, freq, delayUs) {
  if (duty == null) return null;
  if (duty <= 0) return 0;
  if (duty >= 255) return 100;
  return Math.min(100, (duty / 256) * 100 + pwmOffsetPct(freq ?? 1000, delayUs));
}

// The level to show for an output: the operator's own number while the node's
// reported duty and frequency still match it, otherwise what the node is
// actually doing (e.g. after a reboot reset the frequency to 1000 Hz).
export function currentLevel(a, delayUs) {
  if (delayUs == null || a?.mode !== 'pwm') return null;
  const f = a.freq ?? 1000;
  if (a.levelPct != null && pwmDutyCount(a.levelPct, f, delayUs) === a.duty) return a.levelPct;
  return levelFromReport(a.duty, f, delayUs);
}

export const fmtPct = (v) => (v == null ? '—' : `${Math.round(v * 10) / 10}`);

// Whole number 10–1000 Hz, or null when the text isn't one (Custom field).
export function parseFreq(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 10 && n <= 1000 ? n : null;
}
