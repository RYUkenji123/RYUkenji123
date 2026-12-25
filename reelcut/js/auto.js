// Watches a drawing video and works out how to edit it: which way is up,
// where the drawing is, when the hand is actually drawing, where the clean
// ending is, and how much contrast the lines need.
//
// Everything runs on small copies of ~60 frames, so length and resolution
// of the original hardly matter.

import { seekVideo } from "./exporter.js";

const B = 8; // coarse block size, in small-frame pixels

const median = (arr) => arr.sort((a, b) => a - b)[arr.length >> 1];
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

function grabber(v) {
  const k = 384 / Math.max(v.videoWidth, v.videoHeight);
  const w = Math.max(B, Math.round((v.videoWidth * k) / B) * B), h = Math.max(B, Math.round((v.videoHeight * k) / B) * B);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  const cw = w / B, ch = h / B;
  return {
    w, h, cw, ch,
    async at(time) {
      await seekVideo(v, time);
      g.drawImage(v, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      const luma = new Uint8Array(w * h), coarse = new Float32Array(cw * ch * 3);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, j = i * 4, b = (((y / B) | 0) * cw + ((x / B) | 0)) * 3;
        luma[i] = 0.3 * d[j] + 0.59 * d[j + 1] + 0.11 * d[j + 2];
        coarse[b] += d[j] / (B * B);
        coarse[b + 1] += d[j + 1] / (B * B);
        coarse[b + 2] += d[j + 2] / (B * B);
      }
      return { time, luma, coarse };
    },
  };
}

function medianOf(frames, key) {
  const n = frames[0][key].length, out = new Float32Array(n), tmp = new Array(frames.length);
  for (let i = 0; i < n; i++) {
    for (let f = 0; f < frames.length; f++) tmp[f] = frames[f][key][i];
    out[i] = median(tmp);
  }
  return out;
}

/** Per-block colour difference between two coarse frames. */
function blockDiff(a, b) {
  const out = new Float32Array(a.length / 3);
  for (let i = 0; i < out.length; i++) out[i] = (Math.abs(a[i * 3] - b[i * 3]) + Math.abs(a[i * 3 + 1] - b[i * 3 + 1]) + Math.abs(a[i * 3 + 2] - b[i * 3 + 2])) / 3;
  return out;
}

function shareOver(diff, limit, cw, box) {
  let n = 0, hit = 0;
  for (let i = 0; i < diff.length; i++) {
    const x = ((i % cw) + 0.5) / cw, y = (((i / cw) | 0) + 0.5) / (diff.length / cw);
    if (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) continue;
    n++;
    if (diff[i] > limit) hit++;
  }
  return n ? hit / n : 0;
}

/** How much darker each pixel is than its surroundings: pen and pencil lines. */
function inkMap(luma, w, h) {
  const r = 4, sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += luma[y * w + x];
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1), y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    const m = (sat[y1 * (w + 1) + x1] - sat[y0 * (w + 1) + x1] - sat[y1 * (w + 1) + x0] + sat[y0 * (w + 1) + x0]) / ((x1 - x0) * (y1 - y0));
    out[y * w + x] = Math.max(0, m - luma[y * w + x]);
  }
  return out;
}

/** Bright, uncoloured connected areas of the coarse frame, edges shaved off. */
function paperAreas(coarse, cw, ch) {
  const n = cw * ch, lum = new Float32Array(n), ok = new Uint8Array(n);
  for (let i = 0; i < n; i++) lum[i] = 0.3 * coarse[i * 3] + 0.59 * coarse[i * 3 + 1] + 0.11 * coarse[i * 3 + 2];
  const bright = Array.from(lum).sort((a, b) => a - b)[Math.floor(n * 0.93)];
  for (let i = 0; i < n; i++) {
    const r = coarse[i * 3], g = coarse[i * 3 + 1], b = coarse[i * 3 + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    ok[i] = lum[i] > bright * 0.72 && (mx - mn) / (mx + 1) < 0.24 ? 1 : 0;
  }
  const seen = new Uint8Array(n), areas = [];
  for (let s = 0; s < n; s++) {
    if (!ok[s] || seen[s]) continue;
    const cells = [], stack = [s];
    seen[s] = 1;
    while (stack.length) {
      const i = stack.pop(), x = i % cw, y = (i / cw) | 0;
      cells.push(i);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy, j = Y * cw + X;
        if (X >= 0 && X < cw && Y >= 0 && Y < ch && ok[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
    const set = new Set(cells);
    const inner = cells.filter((i) => {
      const x = i % cw, y = (i / cw) | 0;
      return (x === 0 || set.has(i - 1)) && (x === cw - 1 || set.has(i + 1)) && (y === 0 || set.has(i - cw)) && (y === ch - 1 || set.has(i + cw));
    });
    if (cells.length > n * 0.04) areas.push(inner);
  }
  return areas;
}

/** Box holding the middle of a weight map, as fractions of the frame. */
function weightBox(weight, w, h, cut = 0.04) {
  const cols = new Float64Array(w), rows = new Float64Array(h);
  let sum = 0;
  for (let i = 0; i < weight.length; i++) { cols[i % w] += weight[i]; rows[(i / w) | 0] += weight[i]; sum += weight[i]; }
  const range = (a) => {
    let s = 0, lo = 0, hi = a.length;
    for (let i = 0; i < a.length; i++) { s += a[i]; if (s < sum * cut) lo = i + 1; if (s <= sum * (1 - cut)) hi = i + 1; }
    return [lo / a.length, Math.min(1, (hi + 1) / a.length)];
  };
  const [x0, x1] = range(cols), [y0, y1] = range(rows);
  return { x0, x1, y0, y1, sum };
}

/** Same box after turning the frame clockwise. */
export function turnBox(b, rot) {
  if (rot === 90) return { x0: 1 - b.y1, x1: 1 - b.y0, y0: b.x0, y1: b.x1 };
  if (rot === 180) return { x0: 1 - b.x1, x1: 1 - b.x0, y0: 1 - b.y1, y1: 1 - b.y0 };
  if (rot === 270) return { x0: b.y0, x1: b.y1, y0: 1 - b.x1, y1: 1 - b.x0 };
  return b;
}

/** Zoom and pan that put the drawing nicely in an output frame of shape W×H. */
export function frameDrawing(box, rot, vw, vh, W, H, roomForText = false) {
  const b = turnBox(box, rot), side = rot % 180 !== 0;
  const sw = side ? vh : vw, sh = side ? vw : vh;
  const cover = Math.max(W / sw, H / sh);
  const fw = W / (sw * cover), fh = H / (sh * cover); // part of the source visible at zoom 1
  const maxZoom = clamp((sw * fw) / 540, 1.5, 2.2);
  const zoom = clamp(Math.min((0.9 * fw) / (b.x1 - b.x0), (0.72 * fh) / (b.y1 - b.y0)), 1, maxZoom);
  const dw = sw * cover * zoom, dh = sh * cover * zoom;
  const pan = (c, d, D, at) => (d - D > 1 ? clamp(((at - 0.5) * D - (c - 0.5) * d) / ((d - D) / 2), -1, 1) : 0);
  return { mode: "fill", rotate: rot, zoom: +zoom.toFixed(3), x: pan((b.x0 + b.x1) / 2, dw, W, 0.5), y: pan((b.y0 + b.y1) / 2, dh, H, roomForText ? 0.37 : 0.45) };
}

/** @returns plan for one loaded <video>; see the return statement. */
export async function analyseVideo(v, onProgress = () => {}, signal = {}) {
  const D = v.duration, g = grabber(v), { w, h, cw, ch } = g;
  const n = Math.round(clamp(D / 2, 16, 60)), tailN = D > 6 ? 20 : 8;
  const steps = n * 2 + tailN;
  let done = 0;
  const grab = async (time) => {
    if (signal.cancelled) throw new Error("cancelled");
    const f = await g.at(clamp(time, 0, D - 0.05));
    onProgress(++done / steps);
    return f;
  };

  const frames = [];
  for (let i = 0; i < n; i++) {
    const f = await grab(((i + 0.3) * D) / n);
    f.next = (await grab(f.time + 0.35)).coarse;
    frames.push(f);
  }
  const tail = [], tailLen = Math.min(12, D * 0.3);
  for (let i = 0; i < tailN; i++) tail.push(await grab(D - tailLen + ((i + 0.5) * tailLen) / tailN));

  // 1. Which way is up? The arm comes in from the artist's side, so the edge
  //    of the frame with the most movement is the bottom.
  const edge = { top: 0, right: 0, bottom: 0, left: 0 };
  const sd = (x, y) => {
    let s = 0, q = 0;
    const i = (y * cw + x) * 3 + 1;
    for (const f of frames) { s += f.coarse[i]; q += f.coarse[i] ** 2; }
    return Math.sqrt(Math.max(0, q / n - (s / n) ** 2));
  };
  for (let x = 0; x < cw; x++) { edge.top += sd(x, 0) / cw; edge.bottom += sd(x, ch - 1) / cw; }
  for (let y = 0; y < ch; y++) { edge.left += sd(0, y) / ch; edge.right += sd(cw - 1, y) / ch; }
  let rotate = 0;
  if (w > h) {
    const busiest = Object.keys(edge).reduce((a, b) => (edge[b] > edge[a] ? b : a));
    // upright unless another edge clearly wins
    if (edge[busiest] > edge.bottom * 1.25) rotate = { right: 90, left: 270, top: 180, bottom: 0 }[busiest];
  }

  // 2. Where is the drawing? New ink on the page between start and end.
  const some = Math.max(5, Math.round(n * 0.2));
  const start = frames.slice(0, some), end = [...frames.slice(-some), ...tail.filter((_, i) => i % 3 === 0)];
  const endLuma = medianOf(end, "luma"), endCoarse = medianOf(end, "coarse");
  const ink1 = inkMap(endLuma, w, h), ink0 = inkMap(medianOf(start, "luma"), w, h);
  // darkest earlier ink within a pixel or two, so lines that were always there
  // (a reference on a tablet) or a slightly nudged page don't count as new
  const was = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0;
    for (let Y = Math.max(0, y - 2); Y <= Math.min(h - 1, y + 2); Y++) for (let X = Math.max(0, x - 2); X <= Math.min(w - 1, x + 2); X++) m = Math.max(m, ink0[Y * w + X]);
    was[y * w + x] = m;
  }
  let box = null, paper = null, lineDepth = 0, bestScore = 0;
  for (const cells of paperAreas(endCoarse, cw, ch)) {
    const weight = new Float32Array(w * h);
    for (const c of cells) {
      const cx = (c % cw) * B, cy = ((c / cw) | 0) * B;
      for (let y = cy; y < cy + B; y++) for (let x = cx; x < cx + B; x++) {
        const i = y * w + x, d = ink1[i] - was[i];
        weight[i] = d > 3 ? d : 0;
      }
    }
    const b = weightBox(weight, w, h);
    // the page is also where the hand keeps going
    const busy = cells.reduce((q, c) => q + sd(c % cw, (c / cw) | 0), 0) / Math.max(1, cells.length);
    if (b.sum > w * h * 0.002 && b.sum * busy > bestScore) { bestScore = b.sum * busy; box = b; paper = cells; }
  }
  if (!box) {
    // no plain paper (a painting, a tablet): use whatever changed for good
    const d = blockDiff(endCoarse, medianOf(start, "coarse")).map((x) => (x > 12 ? x : 0));
    const b = weightBox(d, cw, ch, 0.08);
    box = b.sum > 40 ? b : { x0: 0.25, x1: 0.75, y0: 0.25, y1: 0.75, sum: 0 };
  }

  // 3. When is the hand drawing? Compare each moment with the page around that time.
  const near = { x0: box.x0 - 0.08, x1: box.x1 + 0.08, y0: box.y0 - 0.08, y1: box.y1 + 0.08 };
  const good = frames.map((f, i) => {
    const a = clamp(i - 7, 0, Math.max(0, n - 15));
    const page = medianOf(frames.slice(a, a + 15), "coarse");
    const hand = shareOver(blockDiff(f.coarse, page), 22, cw, near);
    const move = shareOver(blockDiff(f.coarse, f.next), 7, cw, near);
    // moving, but not swinging right across the picture
    const score = Math.min(1, hand / 0.06) * Math.min(1, move / 0.03) * (move > 0.75 ? 0.3 : 1) * (hand > 0.7 ? 0.5 : 1);
    return { t: f.time, score };
  });

  // 4. The clean ending: the last stretch with the hand out of the way.
  //    Nothing moving between samples, and most of the page as we know it.
  const still = tail.map((f, i) => i > 0 && shareOver(blockDiff(f.coarse, tail[i - 1].coarse), 7, cw, near) < 0.03);
  const isClear = tail.map((f, i) => (still[i] || !!still[i + 1]) && shareOver(blockDiff(f.coarse, endCoarse), 22, cw, near) < 0.4);
  const dt = tailLen / tailN;
  let last = isClear.lastIndexOf(true), out = D, clear = 0;
  if (last >= 0) {
    let first = last;
    while (first > 0 && isClear[first - 1]) first--;
    clear = (last - first + 1) * dt;
    if (clear < 0.9) clear = 0;
    else if (last < tailN - 1) out = tail[last].time + dt * 0.4; // hand comes back to stop the camera
  }
  const firstGood = good.find((s) => s.score > 0.5);
  const inn = firstGood && firstGood.t < D * 0.1 ? Math.max(0, firstGood.t - 0.5) : 0;

  // 5. Colour: aim for clean white paper; the fainter the lines, the more contrast.
  const look = { brightness: 100, contrast: 106, saturation: 104, warmth: 0 };
  if (paper) {
    const lum = paper.map((c) => (0.3 * endCoarse[c * 3] + 0.59 * endCoarse[c * 3 + 1] + 0.11 * endCoarse[c * 3 + 2]) / 255);
    const level = lum.sort((a, b) => a - b)[Math.floor(lum.length * 0.6)];
    const depths = [];
    for (let y = Math.floor(box.y0 * h); y < box.y1 * h; y++) for (let x = Math.floor(box.x0 * w); x < box.x1 * w; x++) depths.push(ink1[y * w + x] || 0);
    lineDepth = depths.sort((a, b) => a - b)[Math.floor(depths.length * 0.97)] / 255;
    const c = clamp(1.68 - (lineDepth - 0.04) * 5, 1.1, 1.65);
    look.contrast = Math.round(c * 100);
    look.brightness = Math.round(clamp(((0.9 - 0.5) / c + 0.5) / level, 0.75, 1.5) * 100);
    look.saturation = c > 1.35 ? 92 : 102; // strong contrast oversaturates skin
  }

  return { rotate, box, good, in: inn, out, clear, look, debug: { edge, lineDepth, paper: !!paper } };
}
