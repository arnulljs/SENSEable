// node --test src/lib/actuationFormat.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtDuration, fmtStrength, toCsv, CSV_COLUMNS } from './actuationFormat.js';

test('fmtDuration', () => {
  assert.equal(fmtDuration(null), '—');
  assert.equal(fmtDuration(NaN), '—');
  assert.equal(fmtDuration(0), '0 ms');
  assert.equal(fmtDuration(999), '999 ms');
  assert.equal(fmtDuration(10004), '10.0 s');
  assert.equal(fmtDuration(3000), '3.00 s');
  assert.equal(fmtDuration(65_400), '1 m 05 s');
  assert.equal(fmtDuration(3_725_000), '1 h 02 m');
});

test('fmtStrength', () => {
  assert.equal(fmtStrength({ kind: 'stop', mode: 'pwm', duty: 0 }), 'OFF');
  assert.equal(fmtStrength({ kind: 'start', mode: 'pwm', duty: 120, levelPct: 50, freq: 100 }), 'PWM 50% @ 100 Hz (sent 120/255)');
  assert.equal(fmtStrength({ kind: 'start', mode: 'pwm', duty: 191, dutyPct: 75 }), 'PWM 191/255 (uncorrected)');
  assert.equal(fmtStrength({ kind: 'start', mode: 'bin', state: 1 }), 'ON (binary)');
});

test('toCsv escapes and neutralises formulas', () => {
  const csv = toCsv([{ issuedBy: 'Ñuñez, "Dane"', ackMessage: '=HYPERLINK("x")', ranMs: 10004, complete: false, cid: 'a\nb' }]);
  const [head, line] = csv.split('\r\n');
  // header cells with commas are quoted, so a CSV parser sees every column
  assert.equal(head.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).length, CSV_COLUMNS.length);
  assert.match(head, /"Requested \(ms, 0 = hold\)"/);
  assert.match(line, /"Ñuñez, ""Dane"""/);
  assert.match(line, /"'=HYPERLINK\(""x""\)"/);
  assert.match(line, /,10004,/);
  assert.match(line, /,false,/);
  assert.match(csv, /"a\nb"/);
});
