// Input clamps for the Control page. The server re-validates everything
// (api/_commands.js, SENSEable-API src/commands.js); these only keep the form
// honest before a command is sent.

// 8-bit PWM duty, 0..255.
export function clampDuty(v) {
  const n = Math.round(Number(v));
  if (Number.isNaN(n)) return 0;
  return Math.min(255, Math.max(0, n));
}

// 8-bit duty → display percent, as the firmware drives it (2026-11-04):
// duty ÷ 256 of the period, except 255, which is fully on.
export function dutyPct(raw) {
  const d = clampDuty(raw);
  return d === 255 ? 100 : Math.round((d / 256) * 1000) / 10;
}

// PWM frequency (Hz), whole number 10–1000 (firmware 2026-11-23).
// Non-numeric → the node's 1000 Hz default.
export function clampFreq(v) {
  const n = Math.round(Number(v));
  if (Number.isNaN(n)) return 1000;
  return Math.min(1000, Math.max(10, n));
}
