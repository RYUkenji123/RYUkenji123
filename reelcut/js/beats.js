// Finds the moments in a song worth cutting on: note/beat onsets (spectral
// flux peaks) and the "drop" (the biggest quiet-to-loud jump).

const N = 1024;

function fftMag(re, im) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const x = re[i]; re[i] = re[j]; re[j] = x; }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = (-2 * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      for (let i = k; i < N; i += len) {
        const j = i + half;
        const xr = re[j] * wr - im[j] * wi, xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

/**
 * @returns {{onsets: number[], hits: number[], loud: number[], duration: number, drop: number|null}}
 * Times in seconds; `hits` is how hard each onset lands (0-1), `loud` the
 * loudness (0-1) of each half second.
 */
export function findBeats(samples, sampleRate) {
  const step = Math.max(1, Math.floor(sampleRate / 16000));
  const sr = sampleRate / step, hop = 256;
  const len = Math.floor(samples.length / step);
  const frames = Math.max(0, Math.floor((len - N) / hop));
  const flux = new Float32Array(frames), level = new Float32Array(frames);
  const win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  let prev = new Float32Array(N / 2);
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = 0; i < N; i++) {
      const x = samples[(f * hop + i) * step];
      e += x * x;
      re[i] = x * win[i];
      im[i] = 0;
    }
    level[f] = 10 * Math.log10(e / N + 1e-7);
    fftMag(re, im);
    const cur = new Float32Array(N / 2);
    let s = 0;
    for (let b = 1; b < N / 2; b++) {
      cur[b] = Math.log1p(20 * Math.hypot(re[b], im[b]));
      if (cur[b] > prev[b]) s += cur[b] - prev[b];
    }
    flux[f] = f ? s : 0;
    prev = cur;
  }
  const time = (f) => (f * hop + N / 2) / sr;

  // peaks that stand out from their surroundings, at least 0.12s apart
  const onsets = [], power = [];
  const r = Math.round((0.4 * sr) / hop), gap = 0.12;
  for (let f = 2; f < frames - 2; f++) {
    if (flux[f] < flux[f - 1] || flux[f] < flux[f + 1] || flux[f] < flux[f - 2] || flux[f] < flux[f + 2]) continue;
    let sum = 0, n = 0;
    for (let i = Math.max(0, f - r); i < Math.min(frames, f + r); i++) { sum += flux[i]; n++; }
    if (flux[f] < (sum / n) * 1.5 || flux[f] < 1) continue;
    if (onsets.length && time(f) - onsets[onsets.length - 1] < gap) continue;
    onsets.push(+time(f).toFixed(3));
    power.push(flux[f]);
  }

  // drop: mean level of the next second minus the previous one
  const w = Math.round(sr / hop), pre = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) pre[f + 1] = pre[f] + level[f];
  let best = 8, drop = null;
  for (let f = w; f < frames - w; f++) {
    const after = (pre[f + w] - pre[f]) / w, before = (pre[f] - pre[f - w]) / w;
    if (time(f) > 2 && after > -30 && before > -60 && after - before > best) { best = after - before; drop = +time(f).toFixed(3); }
  }
  const top = [...power].sort((a, b) => a - b)[Math.floor(power.length * 0.95)] || 1;
  const hits = power.map((x) => +Math.min(1, x / top).toFixed(3));
  const loud = [], half = sr / hop / 2;
  for (let i = 0; (i + 1) * half <= frames; i++) {
    const a = Math.floor(i * half), b = Math.floor((i + 1) * half);
    loud.push((pre[b] - pre[a]) / (b - a));
  }
  const max = Math.max(-60, ...loud);
  return { onsets, hits, loud: loud.map((x) => +Math.max(0, 1 + (x - max) / 25).toFixed(3)), duration: samples.length / sampleRate, drop };
}
