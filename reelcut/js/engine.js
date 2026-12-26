// Timeline model and frame renderer. Everything that decides what a frame
// looks like lives here, so the preview and the export draw identical frames.

export const FORMATS = {
  "9:16": { w: 1080, h: 1920, label: "9:16 · Shorts / Reels / TikTok" },
  "4:5": { w: 1080, h: 1350, label: "4:5 · Instagram feed" },
  "1:1": { w: 1080, h: 1080, label: "1:1 · Square" },
};

export const TEXT_STYLES = {
  diary: { label: "Diary", font: "400 {s}px 'Instrument Serif', 'Times New Roman', serif", fill: "#ffffff", box: null, stroke: "rgba(0,0,0,0.75)", scale: 1.1 },
  label: { label: "Label", font: "400 {s}px 'Instrument Serif', 'Times New Roman', serif", fill: "#ffffff", box: "#000000", stroke: null, scale: 1.05 },
  sketch: { label: "Sketchbook", font: "700 {s}px Caveat, 'Comic Sans MS', cursive", fill: "#2b2420", box: "rgba(251,246,236,0.94)", stroke: null, scale: 1.25 },
  clean: { label: "Clean", font: "800 {s}px Inter, system-ui, sans-serif", fill: "#ffffff", box: null, stroke: "rgba(0,0,0,0.55)", scale: 1 },
  serif: { label: "Editorial", font: "italic 600 {s}px Fraunces, Georgia, serif", fill: "#fff8ee", box: null, stroke: "rgba(20,14,8,0.5)", scale: 1.05 },
  sticker: { label: "Sticker", font: "800 {s}px 'Space Grotesk', Inter, sans-serif", fill: "#1d1a16", box: "#f0a868", stroke: null, scale: 1 },
};

export const RECIPES = {
  short30: { label: "Speedpaint · 30s", target: 30, hook: 1.5, reveal: 3.5 },
  reel15: { label: "Quick reel · 15s", target: 15, hook: 1.2, reveal: 2.5 },
  process60: { label: "Full process · 60s", target: 60, hook: 2, reveal: 5 },
};

export function defaultProject() {
  return {
    format: "9:16",
    fps: 30,
    // mode: auto (one even timelapse) | cuts (short shots sampled across the footage) | manual
    fit: { mode: "auto", target: 30, shotLen: 2.5, cutSpeed: 3, punch: false, ramp: false, fastLen: 0.5, hold: 0 },
    title: { enabled: false, text: "", sub: "", duration: 3, y: 0.3 }, // over the opening footage
    clips: [],
    script: "", // auto mode: laid out into captions
    finalArt: null, // { name, img }
    reference: null, // { name, img }
    hook: { enabled: true, duration: 1.5, text: "wait for it…" },
    reveal: { enabled: true, duration: 3.5, style: "swipe", text: "the final piece ✨" },
    overlays: {
      progress: true,
      timeBadge: true,
      timeText: "",
      handle: "",
      refPip: true,
      refSeconds: 0, // 0 = the whole process
      refLabel: "",
      captions: [], // { id, start, end, text, y }
    },
    style: { text: "sketch", capSize: 0.072, accent: "#d98b4a", bg: "#f4ede1" },
    look: { brightness: 100, contrast: 100, saturation: 100, warmth: 0 },
    music: { name: "", url: "", volume: 0.8, offset: 0, fadeIn: 0.5, fadeOut: 1.5, snap: true, auto: true, part: 0, onsets: [], hits: [], loud: [], duration: 0, drop: null },
  };
}

/** Break a script into caption-sized pieces: by line, then sentence, then clause, 8 words at most. */
export function splitScript(text) {
  const out = [];
  for (const line of text.split(/\n+/)) {
    for (const part of line.trim().split(/(?<=[.!?…।])\s+/)) {
      // keep clauses whole where they fit, joining short ones
      const clauses = [];
      for (const c of part.split(/(?<=[,;:])\s+/)) {
        const words = c.split(/\s+/).filter(Boolean), prev = clauses[clauses.length - 1];
        if (prev && prev.length + words.length <= 8) prev.push(...words);
        else if (words.length) clauses.push(words);
      }
      for (const words of clauses) {
        const n = Math.ceil(words.length / 8);
        for (let i = 0; i < n; i++) out.push(words.slice(Math.round((i * words.length) / n), Math.round(((i + 1) * words.length) / n)).join(" "));
      }
    }
  }
  return out;
}

const readTime = (s) => Math.max(1.1, s.split(" ").length / 2.7 + 0.3);

/** Seconds of video a script needs to be read comfortably. */
export function scriptTime(text) {
  return splitScript(text).reduce((n, s) => n + readTime(s), 0);
}

/** Captions for a script, spread between two times in proportion to their length. */
export function layScript(text, from, to) {
  const parts = splitScript(text), scale = Math.max(0.1, to - from) / Math.max(0.1, scriptTime(text));
  let t = from;
  return parts.map((s, i) => {
    const slot = readTime(s) * scale, c = { id: `s${i}`, text: s, y: 0.76, start: t, end: t + Math.min(slot, readTime(s) * 1.7) };
    t += slot;
    return c;
  });
}

export function clipSrcLen(c) {
  return Math.max(0.05, c.out - c.in);
}

export function buildTimeline(p) {
  const segs = [];
  let t = 0;
  const art = !!p.finalArt;
  const clips = p.clips.filter((c) => c.ready);
  const hookOn = p.hook.enabled && art;
  const revealOn = p.reveal.enabled && (art || clips.length);
  if (hookOn) {
    segs.push({ type: "hook", start: 0, dur: p.hook.duration });
    t += p.hook.duration;
  }
  const srcTotal = clips.reduce((s, c) => s + clipSrcLen(c), 0);
  let autoSpeed = null;
  if (p.fit.mode === "auto" && srcTotal > 0) {
    const budget = Math.max(1, p.fit.target - t - (revealOn ? p.reveal.duration : 0));
    autoSpeed = Math.max(0.25, srcTotal / budget);
  }
  const procStart = t;
  if (p.fit.mode === "cuts" && srcTotal > 0) {
    const budget = Math.max(1, p.fit.target - t - (revealOn ? p.reveal.duration : 0));
    for (const s of planCuts(clips, budget, p, t)) {
      segs.push({ type: "clip", start: t, ...s });
      t += s.dur;
    }
  } else for (const c of clips) {
    const speed = autoSpeed ?? c.speed;
    const dur = clipSrcLen(c) / speed;
    segs.push({ type: "clip", clip: c, start: t, dur, speed });
    t += dur;
  }
  const procEnd = t;
  if (revealOn) {
    segs.push({ type: "reveal", start: t, dur: p.reveal.duration });
    t += p.reveal.duration;
  }
  return { segs, total: t, procStart, procEnd, srcTotal, autoSpeed, lastClip: clips[clips.length - 1] || null };
}

/**
 * Auto sync: where to start the song so it fits the cuts. Tries every start
 * and scores hits landing on cuts, a loud section, and the drop landing
 * mid-video. Returns starts in seconds, best first, at least 4s apart.
 */
export function songParts(p) {
  const m = p.music;
  const { segs, total } = buildTimeline({ ...p, music: { ...m, snap: false } });
  const cuts = segs.slice(1).map((s, i) => ({ t: s.start, reach: Math.min(0.3, 0.4 * Math.min(s.dur, segs[i].dur)), w: 1 }));
  if (!m.onsets.length || !total) return [0];
  // the finished drawing appearing should land on something big
  if (cuts.length) cuts[cuts.length - 1].w = 3;
  const weight = cuts.reduce((n, c) => n + c.w, 0) || 1;
  const all = [];
  const room = Math.max(0, m.duration - total);
  for (let off = 0; off <= room; off += 0.05) {
    let fit = 0, i = 0;
    for (const c of cuts) {
      const at = c.t + off;
      while (i < m.onsets.length && m.onsets[i] < at - c.reach) i++;
      let best = 0;
      for (let k = i; k < m.onsets.length && m.onsets[k] <= at + c.reach; k++) best = Math.max(best, m.hits[k] * (1 - 0.7 * Math.abs(m.onsets[k] - at) / c.reach));
      fit += best * c.w;
    }
    const part = m.loud.slice(Math.floor(off * 2), Math.ceil((off + total) * 2));
    const loud = part.reduce((a, b) => a + b, 0) / (part.length || 1);
    const drop = m.drop == null ? 0 : Math.max(0, 1 - Math.abs((m.drop - off) / total - 0.45) / 0.2);
    all.push({ off: +off.toFixed(2), score: (1.6 * fit) / weight + 0.5 * loud + 0.35 * drop });
  }
  all.sort((a, b) => b.score - a.score);
  const parts = [];
  for (const a of all) {
    if (parts.length === 6) break;
    if (parts.every((x) => Math.abs(x - a.off) >= 4)) parts.push(a.off);
  }
  return parts;
}

/** Cut times for jump-cut mode, relative to the start of the process, ending at `main`. */
function cutTimes(main, minShots, fit, marks, drop) {
  const cuts = [0];
  // optional quick start: a run of very short shots, then room to breathe
  for (let x = 0; ; ) {
    x += fit.ramp && x < main * 0.35 ? fit.fastLen : fit.shotLen;
    if (x > main - 0.4 * fit.shotLen) break;
    cuts.push(x);
  }
  cuts.push(main);
  if (cuts.length - 1 < minShots) return Array.from({ length: minShots + 1 }, (_, i) => (main * i) / minShots);

  const last = cuts.length - 1, gap = 0.2;
  const snapped = [0];
  for (let i = 1; i <= last; i++) {
    const reach = Math.min(0.5, 0.45 * Math.min(cuts[i] - cuts[i - 1], (cuts[i + 1] ?? Infinity) - cuts[i]));
    // prefer hard hits over soft ones that happen to be a little closer
    let best = cuts[i], top = 0;
    for (const m of marks) {
      const s = (0.3 + m.hit) * (1 - Math.abs(m.t - cuts[i]) / reach);
      if (s > top) { top = s; best = m.t; }
    }
    if (best - snapped[snapped.length - 1] >= gap) snapped.push(best);
  }
  // the drop always gets a cut: move the closest one onto it
  if (drop != null && drop > gap && drop < main - gap && snapped.length > 2) {
    let k = 1;
    for (let i = 1; i < snapped.length - 1; i++) if (Math.abs(snapped[i] - drop) < Math.abs(snapped[k] - drop)) k = i;
    snapped[k] = drop;
    snapped.sort((a, b) => a - b);
  }
  const out = snapped.filter((x, i) => i === 0 || i === snapped.length - 1 || x === drop || (x - snapped[i - 1] >= gap && snapped[snapped.length - 1] - x >= gap));
  return out.length - 1 >= minShots ? out : cuts;
}

/** Within its share of the footage, start a shot where the hand is really drawing. */
function bestMoment(clip, lo, hi, even, seed) {
  let best = even, top = 0.5;
  for (const m of clip.auto?.good || []) {
    if (m.t < lo || m.t > hi) continue;
    // the seed shuffles equally good moments, for "New cut"
    const luck = seed ? Math.abs(Math.sin((m.t + 1) * 12.9898 * seed)) * 0.4 : -0.05 * Math.abs(m.t - even) / (hi - lo + 0.01);
    if (m.score > 0.4 && m.score + luck > top) { top = m.score + luck; best = m.t; }
  }
  return best;
}

/**
 * Jump-cut plan: spread short shots across the footage in order, so the
 * drawing still progresses but each shot plays at a watchable speed.
 * With `fit.hold`, the end of the footage plays last as one long shot.
 */
function planCuts(clips, budget, p, t0) {
  const { fit, music } = p;
  const lastClip = clips[clips.length - 1];
  const hold = Math.min(fit.hold, clipSrcLen(lastClip) * 0.5, budget * 0.4);
  const on = music.url && music.snap;
  const rel = (x) => x - music.offset - t0;
  const marks = on ? music.onsets.map((x, i) => ({ t: rel(x), hit: music.hits[i] ?? 0.5 })).filter((m) => m.t > 0 && m.t < budget) : [];
  const cuts = cutTimes(budget - hold, clips.length, fit, marks, on && music.drop != null ? rel(music.drop) : null);
  const n = cuts.length - 1;

  // share the shots out between clips by length, at least one each
  // a short clean ending is slowed down to fill the hold (the page isn't moving)
  const clear = lastClip.auto?.clear && lastClip.out === lastClip.auto.out ? lastClip.auto.clear : 0;
  const holdSrc = clear ? Math.min(hold, clear) : hold;
  const lens = clips.map((c) => clipSrcLen(c) - (c === lastClip ? holdSrc : 0));
  const sum = lens.reduce((a, b) => a + b, 0);
  const counts = clips.map(() => 1);
  for (let left = n - clips.length; left > 0; left--) {
    let k = 0, need = -Infinity;
    lens.forEach((l, i) => { const d = (n * l) / sum - counts[i]; if (d > need) { need = d; k = i; } });
    counts[k]++;
  }

  const out = [];
  clips.forEach((clip, i) => {
    const k = counts[i], slot = lens[i] / k, end = clip.in + lens[i];
    for (let j = 0; j < k; j++) {
      const dur = cuts[out.length + 1] - cuts[out.length];
      const speed = Math.max(0.25, Math.min(fit.cutSpeed, slot / dur));
      const src = Math.min(lens[i], dur * speed);
      // first shot starts at the clip's start, last one finishes at its end
      const even = Math.min(end - src, clip.in + j * slot + Math.max(0, slot - src) * (k > 1 ? j / (k - 1) : 1));
      const from = bestMoment(clip, clip.in + j * slot, Math.min(end, clip.in + (j + 1) * slot) - src, even, fit.seed || 0);
      out.push({ clip, from, to: from + src, dur, speed, zoom: fit.punch && out.length % 2 ? 1.3 : 1 });
    }
  });
  const rest = budget - cuts[n];
  if (rest > 0.05) {
    const src = Math.min(rest, holdSrc);
    out.push({ clip: lastClip, from: lastClip.out - src, to: lastClip.out, dur: rest, speed: src / rest, zoom: 1, hold: true });
  }
  return out;
}

export function segAt(tl, t) {
  for (const s of tl.segs) if (t < s.start + s.dur) return s;
  return tl.segs[tl.segs.length - 1] || null;
}

export function srcTimeFor(seg, t) {
  const c = seg.clip;
  const from = seg.from ?? c.in, to = seg.to ?? c.out;
  return Math.max(from, Math.min(to - 0.02, from + (t - seg.start) * seg.speed));
}

/** The source time a clip's video must show for output time t, or null if it isn't on screen. */
export function wantedTimes(tl, t) {
  const seg = segAt(tl, t);
  const want = new Map();
  if (!seg) return want;
  if (seg.type === "clip") want.set(seg.clip, srcTimeFor(seg, t));
  else if (seg.type === "reveal" && tl.lastClip) want.set(tl.lastClip, tl.lastClip.out - 0.05);
  return want;
}

export function fmtDur(sec) {
  sec = Math.round(sec);
  if (sec >= 3600) {
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h} hr${h > 1 ? "s" : ""}`;
  }
  if (sec >= 60) {
    const m = Math.floor(sec / 60), s = sec % 60;
    return s ? `${m}m ${s}s` : `${m} min`;
  }
  return `${sec} sec`;
}

const ease = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));

// ---- drawing helpers ----

let blurCanvas = null;
function softBackdrop(ctx, src, sw, sh, W, H, fallback) {
  // Cheap, portable blur: draw tiny, then scale up with smoothing.
  ctx.fillStyle = fallback;
  ctx.fillRect(0, 0, W, H);
  if (!src || !sw || !sh) return;
  if (!blurCanvas) blurCanvas = document.createElement("canvas");
  const bw = 27, bh = Math.round((27 * H) / W);
  blurCanvas.width = bw;
  blurCanvas.height = bh;
  const b = blurCanvas.getContext("2d");
  const s = Math.max(bw / sw, bh / sh);
  b.drawImage(src, (bw - sw * s) / 2, (bh - sh * s) / 2, sw * s, sh * s);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.globalAlpha = 0.85;
  ctx.drawImage(blurCanvas, -W * 0.05, -H * 0.05, W * 1.1, H * 1.1);
  ctx.globalAlpha = 0.25;
  ctx.fillStyle = fallback;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

function mediaSize(el) {
  if (!el) return [0, 0];
  if (el.videoWidth) return [el.videoWidth, el.videoHeight];
  return [el.naturalWidth || el.width, el.naturalHeight || el.height];
}

/** Draw a video/image into the frame with fill/fit, zoom, pan and rotation. */
function drawFramed(ctx, el, fr, W, H, bg, extraZoom = 1) {
  const [sw0, sh0] = mediaSize(el);
  if (!sw0) return;
  const rot = ((fr.rotate || 0) % 360 + 360) % 360;
  const sideways = rot === 90 || rot === 270;
  const sw = sideways ? sh0 : sw0, sh = sideways ? sw0 : sh0;
  const fit = fr.mode === "fit";
  if (fit) softBackdrop(ctx, el, sw0, sh0, W, H, bg);
  const base = fit ? Math.min(W / sw, H / sh) : Math.max(W / sw, H / sh);
  const s = base * (fr.zoom || 1) * extraZoom;
  const dw = sw * s, dh = sh * s;
  // pan range is however much overflow there is (or a little drift when fitted)
  const ox = ((Math.max(0, dw - W) / 2) || W * 0.15) * (fr.x || 0);
  const oy = ((Math.max(0, dh - H) / 2) || H * 0.15) * (fr.y || 0);
  ctx.save();
  ctx.translate(W / 2 + ox, H / 2 + oy);
  ctx.rotate((rot * Math.PI) / 180);
  const w = sw0 * s, h = sh0 * s;
  ctx.drawImage(el, -w / 2, -h / 2, w, h);
  ctx.restore();
}

function coverInto(ctx, el, x, y, w, h, zoom = 1) {
  const [sw, sh] = mediaSize(el);
  if (!sw) return;
  const s = Math.max(w / sw, h / sh) * zoom;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.drawImage(el, x + (w - sw * s) / 2, y + (h - sh * s) / 2, sw * s, sh * s);
  ctx.restore();
}

function lookFilter(look) {
  const b = look.brightness, c = look.contrast, s = look.saturation;
  if (b === 100 && c === 100 && s === 100) return "none";
  return `brightness(${b}%) contrast(${c}%) saturate(${s}%)`;
}

function applyWarmth(ctx, W, H, warmth) {
  if (!warmth) return;
  ctx.save();
  ctx.globalCompositeOperation = "soft-light";
  ctx.globalAlpha = Math.min(1, Math.abs(warmth) / 100) * 0.6;
  ctx.fillStyle = warmth > 0 ? "#ff9a3c" : "#3c8cff";
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrap(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const test = line ? line + " " + word : word;
      if (ctx.measureText(test).width > maxW && line) {
        out.push(line);
        line = word;
      } else line = test;
    }
    out.push(line);
  }
  return out;
}

/** Text block centred at (cx, cy). `size` is relative to frame width. */
export function drawText(ctx, text, cx, cy, W, styleKey, opts = {}) {
  if (!text) return;
  const st = TEXT_STYLES[styleKey] || TEXT_STYLES.sketch;
  const size = Math.round(W * (opts.size || 0.072) * st.scale);
  ctx.save();
  ctx.globalAlpha = opts.alpha ?? 1;
  ctx.font = st.font.replace("{s}", size);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = wrap(ctx, text, W * 0.8);
  const lh = size * 1.12;
  const totalH = lh * lines.length;
  const y0 = cy - totalH / 2 + lh / 2;
  const box = opts.box ?? st.box;
  if (box) {
    const padX = size * 0.45, padY = size * 0.22;
    lines.forEach((ln, i) => {
      const w = ctx.measureText(ln).width + padX * 2;
      ctx.fillStyle = box;
      roundRect(ctx, cx - w / 2, y0 + i * lh - lh / 2 - padY / 2, w, lh + padY, size * 0.28);
      ctx.fill();
    });
  }
  lines.forEach((ln, i) => {
    const y = y0 + i * lh;
    if (st.stroke) {
      ctx.shadowColor = st.stroke;
      ctx.shadowBlur = size * 0.35;
      ctx.shadowOffsetY = size * 0.05;
    }
    ctx.fillStyle = opts.fill || st.fill;
    ctx.fillText(ln, cx, y);
  });
  ctx.restore();
  return totalH;
}

function pill(ctx, text, x, y, W, accent, align = "left") {
  const size = Math.round(W * 0.034);
  ctx.save();
  ctx.font = `700 ${size}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  const w = ctx.measureText(text).width + size * 1.3, h = size * 1.9;
  const x0 = align === "right" ? x - w : align === "center" ? x - w / 2 : x;
  ctx.fillStyle = "rgba(24,20,16,0.62)";
  roundRect(ctx, x0, y, w, h, h / 2);
  ctx.fill();
  ctx.fillStyle = "#fff6ea";
  ctx.textAlign = "left";
  ctx.fillText(text, x0 + size * 0.65, y + h / 2 + 1);
  ctx.restore();
  return h;
}

/**
 * Render output time t. `guides` draws platform safe zones (preview only).
 */
export function renderFrame(ctx, p, tl, t, { guides = false } = {}) {
  const { w: W, h: H } = FORMATS[p.format];
  const bg = p.style.bg;
  ctx.save();
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  const seg = segAt(tl, t);
  const art = p.finalArt?.img;
  const filter = lookFilter(p.look);
  const artFrame = { mode: "fit", zoom: 1, x: 0, y: 0, rotate: 0 };

  if (!seg) {
    drawText(ctx, "Add your drawing clips →", W / 2, H / 2, W, "clean", { fill: "#8a8174", box: null });
    ctx.restore();
    return;
  }

  const local = t - seg.start;
  const k = seg.dur ? local / seg.dur : 0;

  ctx.filter = filter;
  if (seg.type === "hook") {
    drawFramed(ctx, art, artFrame, W, H, bg, 1.12 - 0.08 * ease(k));
  } else if (seg.type === "clip") {
    drawFramed(ctx, seg.clip.el, seg.clip.framing, W, H, bg, seg.zoom || 1);
  } else if (seg.type === "reveal") {
    const last = tl.lastClip;
    const kb = 1 + 0.07 * ease(k);
    const style = art ? p.reveal.style : "hold";
    if (style === "swipe" && last) {
      drawFramed(ctx, last.el, last.framing, W, H, bg);
      const edge = ease(Math.min(1, local / 0.9)) * W;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, edge, H);
      ctx.clip();
      drawFramed(ctx, art, artFrame, W, H, bg, kb);
      ctx.restore();
      if (edge < W) {
        ctx.filter = "none";
        ctx.fillStyle = "#fffaf1";
        ctx.fillRect(edge - 4, 0, 8, H);
      }
    } else if (style === "compare" && p.reference?.img) {
      coverInto(ctx, p.reference.img, 0, 0, W, H / 2);
      coverInto(ctx, art, 0, H / 2, W, H / 2, kb);
      ctx.filter = "none";
      ctx.fillStyle = "#fffaf1";
      ctx.fillRect(0, H / 2 - 4, W, 8);
      pill(ctx, "reference", W * 0.05, H * 0.43, W);
      pill(ctx, "mine", W * 0.05, H * 0.93 - W * 0.065, W);
    } else if (style === "flash" && last && art) {
      if (local < 0.35) drawFramed(ctx, last.el, last.framing, W, H, bg);
      else drawFramed(ctx, art, artFrame, W, H, bg, kb);
      const f = Math.max(0, 1 - Math.abs(local - 0.35) / 0.35);
      ctx.filter = "none";
      ctx.fillStyle = `rgba(255,252,245,${f})`;
      ctx.fillRect(0, 0, W, H);
    } else if (art) {
      if (last && local < 0.6) drawFramed(ctx, last.el, last.framing, W, H, bg);
      ctx.globalAlpha = last ? ease(local / 0.6) : 1;
      drawFramed(ctx, art, artFrame, W, H, bg, kb);
      ctx.globalAlpha = 1;
    } else if (last) {
      drawFramed(ctx, last.el, last.framing, W, H, bg, kb);
    }
  }
  ctx.filter = "none";
  applyWarmth(ctx, W, H, p.look.warmth);

  // ---- overlays ----
  const ov = p.overlays;
  const textStyle = p.style.text;
  const inProcess = seg.type === "clip";

  const procT = t - tl.procStart;
  // the reference waits for the title to leave so they never overlap
  const refT = procT - (p.title.enabled ? p.title.duration : 0);
  if (inProcess && ov.refPip && p.reference?.img && refT >= 0 && (!ov.refSeconds || refT < ov.refSeconds)) {
    const img = p.reference.img;
    const [iw, ih] = mediaSize(img);
    const pw = W * 0.26, ph = (pw * ih) / iw;
    const x = W - pw - W * 0.05, y = H * 0.12;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = 24;
    ctx.fillStyle = "#fffaf1";
    roundRect(ctx, x - 8, y - 8, pw + 16, ph + 16, 18);
    ctx.fill();
    ctx.shadowColor = "transparent";
    roundRect(ctx, x, y, pw, ph, 12);
    ctx.clip();
    ctx.drawImage(img, x, y, pw, ph);
    ctx.restore();
    if (ov.refLabel) {
      ctx.save();
      ctx.font = `400 ${Math.round(W * 0.03)}px ui-monospace, Menlo, monospace`;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(0,0,0,0.6)";
      ctx.shadowBlur = 10;
      ctx.fillStyle = "#fff";
      ctx.fillText(ov.refLabel, x - W * 0.04, y + ph / 2);
      ctx.restore();
    }
  }

  if (inProcess && ov.timeBadge) {
    const real = tl.srcTotal;
    const text = ov.timeText || `${fmtDur(real)} → ${fmtDur(tl.procEnd - tl.procStart)}`;
    pill(ctx, "⏱ " + text, W * 0.05, H * 0.12, W);
  }

  if (inProcess && ov.progress) {
    const pk = (t - tl.procStart) / Math.max(0.01, tl.procEnd - tl.procStart);
    const y = H * (p.format === "9:16" ? 0.775 : 0.9), x0 = W * 0.08, bw = W * 0.84, bh = Math.max(6, W * 0.009);
    ctx.save();
    ctx.fillStyle = "rgba(255,250,240,0.45)";
    roundRect(ctx, x0, y, bw, bh, bh / 2);
    ctx.fill();
    ctx.fillStyle = p.style.accent;
    roundRect(ctx, x0, y, Math.max(bh, bw * pk), bh, bh / 2);
    ctx.fill();
    // little pencil tip riding the bar
    const px = x0 + bw * pk;
    ctx.font = `${Math.round(W * 0.05)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillText("✏️", px, y - 2);
    ctx.restore();
  }

  if (seg.type === "hook" && p.hook.text) {
    const a = Math.min(1, local / 0.25);
    drawText(ctx, p.hook.text, W / 2, H * 0.72, W, textStyle, { alpha: a, size: 0.085 });
  }
  if (seg.type === "reveal" && p.reveal.text) {
    const a = ease((local - 0.7) / 0.4);
    if (a > 0) drawText(ctx, p.reveal.text, W / 2, H * 0.74, W, textStyle, { alpha: a, size: 0.08 });
  }
  if (inProcess && p.title.enabled && procT < p.title.duration) {
    const a = Math.min(1, (p.title.duration - procT) / 0.3); // on from frame one, so it works as the cover
    const lines = drawText(ctx, p.title.text, W / 2, H * p.title.y, W, textStyle, { alpha: a, size: 0.115 });
    if (p.title.sub) drawText(ctx, p.title.sub, W / 2, H * p.title.y + (lines || 0) / 2 + W * 0.055, W, textStyle, { alpha: a, size: 0.06 });
  }
  for (const c of ov.captions) {
    if (t >= c.start && t < c.end && c.text) {
      const a = Math.min(1, (t - c.start) / 0.2, (c.end - t) / 0.2);
      drawText(ctx, c.text, W / 2, H * (c.y ?? 0.68), W, textStyle, { alpha: a, size: p.style.capSize });
    }
  }
  if (ov.handle) {
    ctx.save();
    ctx.font = `600 ${Math.round(W * 0.032)}px Inter, system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(255,250,240,0.85)";
    ctx.shadowColor = "rgba(0,0,0,0.5)";
    ctx.shadowBlur = 8;
    ctx.fillText(ov.handle, W / 2, H * 0.06);
    ctx.restore();
  }

  if (guides) drawGuides(ctx, p, W, H);
  ctx.restore();
}

function drawGuides(ctx, p, W, H) {
  ctx.save();
  ctx.fillStyle = "rgba(217,120,106,0.16)";
  ctx.strokeStyle = "rgba(217,120,106,0.7)";
  ctx.setLineDash([14, 10]);
  ctx.lineWidth = 3;
  if (p.format === "9:16") {
    // Where Shorts/Reels put the caption, buttons and title bar.
    const top = H * 0.07, bottom = H * 0.2, right = W * 0.15;
    ctx.fillRect(0, 0, W, top);
    ctx.fillRect(0, H - bottom, W, bottom);
    ctx.fillRect(W - right, top, right, H - top - bottom);
    ctx.strokeRect(W * 0.04, top, W - right - W * 0.04, H - top - bottom);
  } else {
    ctx.strokeRect(W * 0.05, H * 0.05, W * 0.9, H * 0.9);
  }
  ctx.restore();
}
