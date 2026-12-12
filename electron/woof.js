// Sassy's puppy sounds, synthesized (original, no samples). A straight port of `enum Woof` in src/main.swift:
// harmonic oscillator + pitch contour, two Gaussian "formant" weights, vibrato, a breath-noise burst, a light echo.
'use strict';
const RATE = 44100;

function bark(dur, o) {
  const { f0a, f0b, f0c, f1, f2, gain, vibHz = 28, vibDepth = 0.025, sustain = false, breath = 0.35 } = o;
  const n = Math.floor(dur * RATE), out = new Float64Array(n);
  let phase = 0, hp = 0, lastNoise = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE, x = t / dur;
    const f0 = x < 0.3 ? f0a + (f0b - f0a) * (x / 0.3) : f0b + (f0c - f0b) * ((x - 0.3) / 0.7);
    const vib = 1 + vibDepth * Math.sin(2 * Math.PI * vibHz * t);
    phase += 2 * Math.PI * f0 * vib / RATE;
    let s = 0;
    for (let k = 1; k <= 14; k++) {
      const f = k * f0;
      if (f > 9000) break;
      const w = Math.exp(-(((f - f1) / 420) ** 2)) + 0.65 * Math.exp(-(((f - f2) / 650) ** 2)) + 0.12 / k;
      s += w * Math.sin(k * phase);
    }
    const r = Math.random() * 2 - 1;
    hp = 0.85 * (hp + r - lastNoise);
    lastNoise = r;
    const noiseEnv = Math.exp(-t / 0.018);
    const env = sustain
      ? Math.min(1, t / 0.04) * Math.pow(Math.sin(Math.PI * Math.min(1, x)), 0.6)
      : Math.min(1, t / 0.006) * Math.pow(Math.max(0, 1 - x), 1.6) * (0.6 + 0.4 * Math.sin(Math.PI * Math.min(1, x * 1.4)));
    out[i] = gain * (env * s + breath * noiseEnv * hp);
  }
  return out;
}

function mix(total, parts) {
  const buf = new Float64Array(Math.floor(total * RATE));
  for (const [b, at] of parts) {
    const o = Math.floor(at * RATE);
    for (let i = 0; i < b.length && o + i < buf.length; i++) buf[o + i] += b[i];
  }
  return encode(buf);
}

function encode(buf) {
  const d = Math.floor(0.045 * RATE);
  for (let i = buf.length - 1; i >= d; i--) buf[i] += 0.18 * buf[i - d];
  let peak = 1e-9;
  for (const v of buf) peak = Math.max(peak, Math.abs(v));
  const bytes = buf.length * 2, out = Buffer.alloc(44 + bytes);
  out.write('RIFF', 0); out.writeUInt32LE(36 + bytes, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(bytes, 40);
  for (let i = 0; i < buf.length; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, buf[i] / peak * 0.85)) * 32767), 44 + i * 2);
  return out;
}

/** Happy "arf arf yip": every finished task. */
const makeWav = () => mix(0.78, [
  [bark(0.13, { f0a: 620, f0b: 980, f0c: 560, f1: 1250, f2: 2700, gain: 1.0 }), 0.0],
  [bark(0.12, { f0a: 700, f0b: 1080, f0c: 640, f1: 1350, f2: 2850, gain: 0.95 }), 0.19],
  [bark(0.21, { f0a: 820, f0b: 1500, f0c: 1350, f1: 1700, f2: 3200, gain: 0.7 }), 0.42],
]);

/** Sad falling whimper, sob, sigh: a failed task or a crashed process. */
const makeWhimperWav = () => mix(1.25, [
  [bark(0.55, { f0a: 1050, f0b: 1180, f0c: 640, f1: 1100, f2: 2500, gain: 0.8, vibHz: 6.5, vibDepth: 0.05, sustain: true, breath: 0.12 }), 0.0],
  [bark(0.32, { f0a: 900, f0b: 960, f0c: 560, f1: 1000, f2: 2300, gain: 0.6, vibHz: 9, vibDepth: 0.07, sustain: true, breath: 0.1 }), 0.6],
  [bark(0.18, { f0a: 520, f0b: 540, f0c: 400, f1: 800, f2: 2000, gain: 0.35, vibHz: 5, vibDepth: 0.02, sustain: true, breath: 0.5 }), 1.02],
]);

/** Yawn, "mm", squeak: long-running tasks. */
const makeYawnWav = () => mix(1.55, [
  [bark(1.0, { f0a: 560, f0b: 900, f0c: 330, f1: 1000, f2: 2200, gain: 0.75, vibHz: 4, vibDepth: 0.03, sustain: true, breath: 0.3 }), 0.0],
  [bark(0.3, { f0a: 340, f0b: 350, f0c: 290, f1: 520, f2: 1500, gain: 0.3, vibHz: 3, vibDepth: 0.01, sustain: true, breath: 0.15 }), 0.9],
  [bark(0.13, { f0a: 1300, f0b: 1750, f0c: 1600, f1: 1700, f2: 3300, gain: 0.45 }), 1.33],
]);

/** "Needs you": two quick rising yips and a questioning lift. Urgent but friendly, cuts through without a startle. */
const makeAlertWav = () => mix(0.62, [
  [bark(0.09, { f0a: 900, f0b: 1500, f0c: 1250, f1: 1650, f2: 3100, gain: 0.9, breath: 0.2 }), 0.0],
  [bark(0.09, { f0a: 950, f0b: 1600, f0c: 1350, f1: 1700, f2: 3200, gain: 0.9, breath: 0.2 }), 0.14],
  [bark(0.22, { f0a: 1000, f0b: 1150, f0c: 1700, f1: 1800, f2: 3300, gain: 0.65, vibHz: 7, vibDepth: 0.03, sustain: true, breath: 0.1 }), 0.33],
]);

/** "Hello": a soft rising "arroo" and a happy yip. Your day plan is ready. */
const makeHelloWav = () => mix(1.05, [
  [bark(0.55, { f0a: 520, f0b: 760, f0c: 980, f1: 1000, f2: 2300, gain: 0.7, vibHz: 5, vibDepth: 0.035, sustain: true, breath: 0.15 }), 0.0],
  [bark(0.14, { f0a: 820, f0b: 1400, f0c: 1250, f1: 1650, f2: 3100, gain: 0.75 }), 0.68],
]);

module.exports = { makeWav, makeWhimperWav, makeYawnWav, makeAlertWav, makeHelloWav };
