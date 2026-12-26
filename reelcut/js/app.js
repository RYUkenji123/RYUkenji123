import {
  FORMATS, TEXT_STYLES, RECIPES, defaultProject, buildTimeline, segAt, srcTimeFor,
  wantedTimes, renderFrame, fmtDur, clipSrcLen, songParts, layScript, scriptTime,
} from "./engine.js";
import { exportVideo, canFastExport, decodeMusic } from "./exporter.js";
import { findBeats } from "./beats.js";
import { analyseVideo, frameDrawing } from "./auto.js";

const $ = (id) => document.getElementById(id);
const SETTINGS_KEY = "reelcut.settings.v1";
const PREVIEW_SCALE = 0.5;

// ---------- state ----------
const p = defaultProject();
loadSettings();
let tl = buildTimeline(p);
let t = 0;
let playing = false;
let selId = null;
let tab = "pace";
let showGuides = true;
let uid = 1;

const canvas = $("preview");
const ctx = canvas.getContext("2d", { alpha: false });
const musicEl = new Audio();
// When hosted as a Claude artifact, plain downloads are blocked; the platform offers a save prompt instead.
let platformDownloads = null;
try { window.claude?.use?.("downloads").then((d) => (platformDownloads = d)).catch(() => {}); } catch {}

function toast(msg) {
  const el = h("div", { class: "toast" }, msg);
  document.body.append(el);
  setTimeout(() => el.remove(), 4500);
}
musicEl.preload = "auto";

// ---------- helpers ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k === "value") el.value = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(kid));
  return el;
}
const fmtClock = (s) => {
  s = Math.max(0, s);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
};
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const selClip = () => p.clips.find((c) => c.id === selId) || null;

function saveSettings() {
  const { clips, finalArt, reference, ...rest } = p;
  const music = { ...p.music, url: "", name: "", offset: 0, part: 0, onsets: [], hits: [], loud: [], drop: null };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...rest, music }));
  } catch {}
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
    if (!s) return;
    for (const k of ["script", "format", "fps", "fit", "title", "hook", "reveal", "overlays", "style", "look", "music"]) {
      if (s[k] != null) p[k] = typeof s[k] === "object" ? { ...p[k], ...s[k] } : s[k];
    }
  } catch {}
}

let saveTimer = 0;
// Line the song up with the cuts again whenever the cuts change.
let syncKey = "", parts = [0];
function syncSong() {
  const m = p.music;
  if (!m.url || !m.auto || !m.onsets.length) return;
  const { segs, total } = buildTimeline({ ...p, music: { ...m, snap: false } });
  const key = [m.url, total, ...segs.map((s) => s.start.toFixed(2))].join();
  if (key !== syncKey) { syncKey = key; parts = songParts(p); }
  m.offset = parts[m.part % parts.length];
  if ($("songNote")) $("songNote").textContent = songNote();
}
function songNote() {
  const m = p.music;
  if (!m.url) return "It picks the best part of the song and syncs it to the cuts.";
  if (!m.onsets.length) return `${m.name} is added.`;
  return m.auto ? `${m.name} is synced to your cuts, starting at ${fmtClock(m.offset)}.` : `${m.name} plays from ${fmtClock(m.offset)}.`;
}

function changed({ inspector = false, media = false } = {}) {
  syncSong();
  tl = buildTimeline(p);
  t = clamp(t, 0, Math.max(0, tl.total - 0.001));
  renderTimeline();
  if (media) renderMedia();
  if (inspector) renderInspector();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 300);
}

// ---------- media loading ----------
function loadVideo(file) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.crossOrigin = "anonymous";
    v.src = URL.createObjectURL(file);
    v.onerror = () => reject(new Error(`Can't read ${file.name}`));
    v.onloadedmetadata = async () => {
      if (!v.videoWidth) return reject(new Error(`This browser can hear ${file.name} but can't show it. It's probably HEVC (H.265)`));
      // Some screen recorders write WebM without a duration; find it by seeking to the end.
      if (!isFinite(v.duration)) {
        await new Promise((r) => {
          v.ontimeupdate = () => { v.ontimeupdate = null; r(); };
          v.currentTime = 1e9;
        });
      }
      resolve(v);
    };
  });
}

function thumbOf(v, at) {
  return new Promise((resolve) => {
    const done = () => {
      v.removeEventListener("seeked", done);
      const c = document.createElement("canvas");
      c.width = 120;
      c.height = 120;
      const g = c.getContext("2d");
      const s = Math.max(120 / v.videoWidth, 120 / v.videoHeight);
      g.drawImage(v, (120 - v.videoWidth * s) / 2, (120 - v.videoHeight * s) / 2, v.videoWidth * s, v.videoHeight * s);
      resolve(c.toDataURL("image/jpeg", 0.7));
    };
    v.addEventListener("seeked", done);
    v.currentTime = at;
  });
}

async function addClips(files) {
  for (const file of files) {
    if (!file.type.startsWith("video/")) continue;
    const clip = { id: uid++, name: file.name, el: null, ready: false, duration: 0, in: 0, out: 0, speed: 8, thumb: "", framing: { mode: "fill", zoom: 1, x: 0, y: 0, rotate: 0 } };
    p.clips.push(clip);
    renderMedia();
    try {
      const v = await loadVideo(file);
      clip.el = v;
      clip.duration = v.duration;
      clip.out = v.duration;
      // Landscape footage in a vertical frame usually looks best fitted, not cropped.
      const vertical = FORMATS[p.format].h > FORMATS[p.format].w;
      if (vertical && v.videoWidth > v.videoHeight * 1.2) clip.framing.mode = "fit";
      clip.thumb = await thumbOf(v, Math.min(v.duration * 0.6, v.duration - 0.1));
      clip.ready = true;
      if (!selId) selId = clip.id;
    } catch (e) {
      toast(e.message + ". Try an MP4 (H.264) or WebM file.");
      p.clips = p.clips.filter((c) => c !== clip);
    }
    changed({ media: true, inspector: true });
  }
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Can't read ${file.name}`));
    img.src = URL.createObjectURL(file);
  });
}

function pickFile(accept, cb) {
  const inp = h("input", { type: "file", accept });
  inp.onchange = () => inp.files[0] && cb(inp.files[0]);
  inp.click();
}

// ---------- left panel ----------
function renderMedia() {
  const list = $("clipList");
  list.replaceChildren(
    ...p.clips.map((c, i) =>
      h("li", { class: c.id === selId ? "sel" : "", onclick: () => selectClip(c.id, true) },
        c.thumb ? h("img", { class: "thumb", src: c.thumb, alt: "" }) : h("div", { class: "thumb" }),
        h("div", { style: "min-width:0" },
          h("div", { class: "name", title: c.name }, c.name),
          h("div", { class: "meta" }, c.ready ? `${fmtDur(c.duration)}${c.in > 0 || c.out < c.duration ? ` · trimmed to ${fmtDur(clipSrcLen(c))}` : ""}` : "loading…")
        ),
        h("div", { class: "acts" },
          h("button", { class: "ghost", title: "Move up", disabled: i === 0, onclick: (e) => { e.stopPropagation(); move(i, -1); } }, "▲"),
          h("button", { class: "ghost", title: "Move down", disabled: i === p.clips.length - 1, onclick: (e) => { e.stopPropagation(); move(i, 1); } }, "▼"),
          h("button", { class: "ghost", title: "Remove", onclick: (e) => { e.stopPropagation(); removeClip(c); } }, "✕")
        )
      )
    )
  );
  imageSlot($("artSlot"), p.finalArt, "Add final artwork", (img, name) => (p.finalArt = img ? { img, name } : null));
  imageSlot($("refSlot"), p.reference, "Add reference photo", (img, name) => (p.reference = img ? { img, name } : null));

  const ms = $("musicSlot");
  ms.className = "slot" + (p.music.url ? " filled" : "");
  ms.replaceChildren(
    h("div", { style: "font-size:22px;width:48px;text-align:center" }, "♪"),
    h("div", { class: "grow" }, p.music.url ? h("b", { title: p.music.name }, p.music.name) : h("span", { class: "hint" }, "Lo-fi, piano… anything you have rights to use")),
    p.music.url
      ? h("button", { class: "ghost", onclick: () => { p.music.url = ""; p.music.name = ""; p.music.onsets = []; p.music.drop = null; musicEl.removeAttribute("src"); changed({ media: true, inspector: true }); } }, "✕")
      : h("button", { onclick: pickMusic }, "Add")
  );
}

function pickMusic() {
  pickFile("audio/*", async (f) => {
    p.music.url = URL.createObjectURL(f);
    p.music.name = f.name;
    musicEl.src = p.music.url;
    changed({ media: true, inspector: true });
    await analyseMusic();
    if (simple()) { renderAuto(); replay(); }
  });
}

async function analyseMusic() {
  const m = p.music, url = m.url;
  m.onsets = [];
  m.drop = null;
  Object.assign(m, { offset: 0, part: 0, auto: true });
  syncKey = "";
  try {
    const buf = await decodeMusic(url);
    if (m.url !== url) return; // replaced while decoding
    Object.assign(m, findBeats(buf.getChannelData(0), buf.sampleRate));
  } catch {
    toast("Couldn't analyse this song, so cuts won't follow the beat.");
  }
  changed({ inspector: true });
}

function imageSlot(el, val, label, set) {
  el.className = "slot" + (val ? " filled" : "");
  el.replaceChildren(
    val ? h("img", { src: val.img.src, alt: "" }) : h("div", { style: "font-size:22px;width:48px;text-align:center;color:var(--text-3)" }, "🖼"),
    h("div", { class: "grow" }, val ? h("b", { title: val.name }, val.name) : h("span", { class: "hint" }, "PNG or JPG")),
    val
      ? h("button", { class: "ghost", onclick: () => { set(null); changed({ media: true, inspector: true }); } }, "✕")
      : h("button", { onclick: () => pickFile("image/*", async (f) => { set(await loadImage(f), f.name); changed({ media: true, inspector: true }); }) }, label.split(" ")[0])
  );
}

function move(i, d) {
  const [c] = p.clips.splice(i, 1);
  p.clips.splice(i + d, 0, c);
  changed({ media: true });
}
function removeClip(c) {
  c.el?.pause();
  if (c.el) URL.revokeObjectURL(c.el.src);
  p.clips = p.clips.filter((x) => x !== c);
  if (selId === c.id) selId = p.clips[0]?.id ?? null;
  changed({ media: true, inspector: true });
}
function selectClip(id, jump) {
  selId = id;
  if (jump) {
    const seg = tl.segs.find((s) => s.type === "clip" && s.clip.id === id);
    if (seg) seek(seg.start + 0.001);
  }
  tab = "clip";
  renderMedia();
  renderTimeline();
  renderInspector();
}

// drop zone
const drop = $("clipDrop");
$("clipInput").onchange = (e) => { addClips([...e.target.files]); e.target.value = ""; };
for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); });
for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, () => drop.classList.remove("over"));
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (files.some((f) => f.type.startsWith("video/"))) (simple() ? autoEdit : addClips)(files);
});

// ---------- timeline ----------
function renderTimeline() {
  const track = $("track");
  const total = tl.total || 1;
  if (!tl.segs.length) {
    track.replaceChildren(h("div", { class: "empty", style: "padding:12px;flex:1" }, "Your edit appears here"));
  } else {
    track.replaceChildren(
      ...tl.segs.map((s) => {
        const label = s.type === "hook" ? "Hook" : s.type === "reveal" ? "Reveal" : `${s.speed < 10 ? s.speed.toFixed(1) : Math.round(s.speed)}×`;
        const el = h("div", {
          class: `seg ${s.type}${s.type === "clip" && s.clip.id === selId ? " sel" : ""}`,
          style: `width:${(s.dur / total) * 100}%`,
          title: s.type === "clip" ? `${s.clip.name}: ${fmtDur(clipSrcLen(s.clip))} → ${s.dur.toFixed(1)}s` : `${s.type} ${s.dur}s`,
        }, h("span", {}, label));
        if (s.type === "clip" && s.clip.thumb) el.style.backgroundImage = `url(${s.clip.thumb})`;
        return el;
      })
    );
  }
  $("capTrack").replaceChildren(
    ...p.overlays.captions.map((c) =>
      h("div", { class: "cap", style: `left:${(c.start / total) * 100}%;width:${(Math.max(0.1, c.end - c.start) / total) * 100}%`, title: c.text }, c.text || "…")
    )
  );
}

const timeline = $("timeline");
let scrubbing = false;
function scrubTo(e) {
  const r = $("track").getBoundingClientRect();
  const k = clamp((e.clientX - r.left) / r.width, 0, 1);
  const nt = k * tl.total;
  seek(nt);
  const seg = segAt(tl, nt);
  if (seg?.type === "clip" && seg.clip.id !== selId) {
    selId = seg.clip.id;
    renderMedia();
    renderTimeline();
    if (tab === "clip") renderInspector();
  }
}
timeline.addEventListener("pointerdown", (e) => { scrubbing = true; timeline.setPointerCapture(e.pointerId); scrubTo(e); });
timeline.addEventListener("pointermove", (e) => scrubbing && scrubTo(e));
timeline.addEventListener("pointerup", () => (scrubbing = false));

// ---------- playback ----------
function seek(nt) {
  t = clamp(nt, 0, Math.max(0, tl.total - 0.001));
  if (playing) syncMusic(true);
}
function syncMusic(force) {
  if (!p.music.url) return;
  const want = t + p.music.offset;
  if (force || Math.abs(musicEl.currentTime - want) > 0.3) musicEl.currentTime = want;
  // fades in preview
  const fi = p.music.fadeIn, fo = p.music.fadeOut;
  let g = 1;
  if (fi > 0) g = Math.min(g, t / fi);
  if (fo > 0) g = Math.min(g, (tl.total - t) / fo);
  musicEl.volume = clamp(g * p.music.volume, 0, 1);
}
function setPlaying(on) {
  if (on && !tl.segs.length) return;
  playing = on;
  $("playBtn").textContent = on ? "❚❚" : "▶";
  if (on) {
    if (t >= tl.total - 0.05) t = 0;
    if (p.music.url) { syncMusic(true); musicEl.play().catch(() => {}); }
  } else {
    musicEl.pause();
    for (const c of p.clips) c.el?.pause();
  }
}
$("playBtn").onclick = () => setPlaying(!playing);
$("guidesChk").onchange = (e) => (showGuides = e.target.checked);
document.addEventListener("keydown", (e) => {
  if (e.target.closest("input, textarea, select")) return;
  if (e.code === "Space") { e.preventDefault(); setPlaying(!playing); }
  if (e.code === "ArrowLeft") seek(t - (e.shiftKey ? 1 : 1 / 30));
  if (e.code === "ArrowRight") seek(t + (e.shiftKey ? 1 : 1 / 30));
});

function syncVideos() {
  const want = wantedTimes(tl, t);
  const seg = segAt(tl, t);
  for (const c of p.clips) {
    if (!c.el) continue;
    if (!want.has(c)) { if (!c.el.paused) c.el.pause(); continue; }
    const st = want.get(c);
    const v = c.el;
    const realtime = playing && seg?.type === "clip" && seg.clip === c && seg.speed <= 16;
    if (realtime) {
      if (v.playbackRate !== seg.speed) {
        try { v.playbackRate = seg.speed; } catch {}
      }
      if (v.paused) v.play().catch(() => {});
      if (Math.abs(v.currentTime - st) > Math.max(0.3, seg.speed * 0.12)) v.currentTime = st;
    } else {
      if (!v.paused) v.pause();
      if (!v.seeking && Math.abs(v.currentTime - st) > 0.01) v.currentTime = st;
    }
  }
}

let exporting = false; // the exporter seeks the same video elements, so the preview must leave them alone
let last = performance.now();
function frame(now) {
  if (exporting) { last = now; return requestAnimationFrame(frame); }
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (playing) {
    t += dt;
    if (t >= tl.total) { t = tl.total - 0.001; setPlaying(false); }
    syncMusic(false);
  }
  syncVideos();
  const { w, h: H } = FORMATS[p.format];
  const cw = Math.round(w * PREVIEW_SCALE), ch = Math.round(H * PREVIEW_SCALE);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  ctx.setTransform(PREVIEW_SCALE, 0, 0, PREVIEW_SCALE, 0, 0);
  renderFrame(ctx, p, tl, t, { guides: showGuides && !playing && !simple() });
  $("timeLabel").textContent = `${fmtClock(t)} / ${fmtClock(tl.total)}`;
  $("playhead").style.left = `${tl.total ? (t / tl.total) * 100 : 0}%`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// drag / zoom the clip under the playhead
let drag = null;
canvas.addEventListener("pointerdown", (e) => {
  const seg = segAt(tl, t);
  if (seg?.type !== "clip") return;
  canvas.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, fr: seg.clip.framing, x0: seg.clip.framing.x, y0: seg.clip.framing.y };
  if (selId !== seg.clip.id) selectClip(seg.clip.id, false);
});
canvas.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const r = canvas.getBoundingClientRect();
  drag.fr.x = clamp(drag.x0 + ((e.clientX - drag.x) / r.width) * 2, -1, 1);
  drag.fr.y = clamp(drag.y0 + ((e.clientY - drag.y) / r.height) * 2, -1, 1);
});
canvas.addEventListener("pointerup", () => { if (drag) { drag = null; if (tab === "clip") renderInspector(); } });
canvas.addEventListener("wheel", (e) => {
  const seg = segAt(tl, t);
  if (seg?.type !== "clip") return;
  e.preventDefault();
  const fr = seg.clip.framing;
  fr.zoom = clamp(fr.zoom * Math.exp(-e.deltaY * 0.0015), 1, 4);
  if (tab === "clip") renderInspector();
}, { passive: false });

// ---------- inspector ----------
const TABS = { clip: "Clip", pace: "Pacing", text: "Text", look: "Look", music: "Music" };
function renderTabs() {
  $("tabs").replaceChildren(
    ...Object.entries(TABS).map(([k, label]) => h("button", { class: tab === k ? "on" : "", onclick: () => { tab = k; renderTabs(); renderInspector(); } }, label))
  );
}

function slider({ label, min, max, step = 1, value, fmt = (v) => v, oninput, onchange }) {
  const out = h("output", {}, fmt(value));
  const inp = h("input", { type: "range", min, max, step, value });
  inp.addEventListener("input", () => { out.textContent = fmt(+inp.value); oninput(+inp.value); });
  if (onchange) inp.addEventListener("change", () => onchange(+inp.value));
  return h("div", { class: "field" }, h("label", {}, label, out), inp);
}
function toggle(label, value, on) {
  return h("label", { class: "chk", style: "margin-bottom:8px" }, h("input", { type: "checkbox", checked: value, onchange: (e) => on(e.target.checked) }), label);
}
function choice(options, value, on) {
  return h("div", { class: "seg-btns" }, ...Object.entries(options).map(([k, l]) => h("button", { class: value === k ? "on" : "", onclick: () => on(k) }, l)));
}
function textField(label, value, on, { area = false, placeholder = "" } = {}) {
  const el = h(area ? "textarea" : "input", { type: area ? null : "text", value, placeholder });
  el.addEventListener("input", () => on(el.value));
  return h("div", { class: "field" }, label && h("div", { class: "lbl" }, label), el);
}
const field = (label, ...kids) => h("div", { class: "field" }, h("div", { class: "lbl" }, label), ...kids);

function renderInspector() {
  renderTabs();
  const box = $("inspector");
  const views = { clip: clipView, pace: paceView, text: textView, look: lookView, music: musicView };
  box.replaceChildren(...[].concat(views[tab]()).filter((x) => x != null && x !== false));
}

function clipView() {
  const c = selClip();
  if (!c) return h("div", { class: "empty" }, "Add a drawing clip, then select it here to trim, speed up and frame it.");
  if (!c.ready) return h("div", { class: "empty" }, "Loading clip…");
  const segs = tl.segs.filter((s) => s.type === "clip" && s.clip === c);
  const first = segs[0], lastSeg = segs[segs.length - 1];
  const seg = segs.find((s) => t >= s.start && t < s.start + s.dur) || first;
  const onScreen = segs.reduce((n, s) => n + s.dur, 0);
  const auto = p.fit.mode !== "manual";
  const step = c.duration > 600 ? 1 : 0.1;
  const jumpTo = (which) => seg && seek(which === "in" ? first.start + 0.001 : lastSeg.start + lastSeg.dur - 0.01);
  const here = seg && t >= seg.start && t < seg.start + seg.dur ? srcTimeFor(seg, t) : null;
  return [
    h("h3", { style: "margin-bottom:10px" }, c.name),
    h("div", { class: "card" },
      h("div", { class: "stat" }, "Recording", h("b", {}, fmtDur(c.duration))),
      h("div", { class: "stat" }, "Used", h("b", {}, fmtDur(clipSrcLen(c)))),
      h("div", { class: "stat" }, "On screen", h("b", {}, `${onScreen.toFixed(1)}s${segs.length > 1 ? ` in ${segs.length} shots` : ""} at ${seg ? (seg.speed < 10 ? seg.speed.toFixed(1) : Math.round(seg.speed)) : 0}×`))
    ),
    slider({ label: "Start", min: 0, max: c.duration, step, value: c.in, fmt: fmtClock, oninput: (v) => { c.in = Math.min(v, c.out - 0.5); changed(); jumpTo("in"); }, onchange: () => changed({ media: true, inspector: true }) }),
    slider({ label: "End", min: 0, max: c.duration, step, value: c.out, fmt: fmtClock, oninput: (v) => { c.out = Math.max(v, c.in + 0.5); changed(); jumpTo("out"); }, onchange: () => changed({ media: true, inspector: true }) }),
    h("div", { class: "row", style: "margin:-4px 0 14px" },
      h("button", { disabled: here == null, onclick: () => { c.in = here; changed({ media: true, inspector: true }); } }, "Start here"),
      h("button", { disabled: here == null, onclick: () => { c.out = Math.max(c.in + 0.5, here); changed({ media: true, inspector: true }); } }, "End here")
    ),
    auto
      ? h("div", { class: "note" }, `Speed is set automatically so the whole video lands on ${p.fit.target}s. Switch Pacing to “Manual” to set each clip's speed.`)
      : slider({ label: "Speed", min: 0, max: 100, step: 1, value: speedToSlider(c.speed), fmt: (v) => `${fmtSpeed(sliderToSpeed(v))}×`, oninput: (v) => { c.speed = sliderToSpeed(v); changed(); } }),
    h("h3", { style: "margin:16px 0 8px" }, "Framing"),
    field("Mode", choice({ fill: "Fill (crop)", fit: "Fit (blur bg)" }, c.framing.mode, (m) => { c.framing.mode = m; renderInspector(); })),
    field("Rotate", choice({ 0: "0°", 90: "90°", 180: "180°", 270: "270°" }, String(c.framing.rotate), (r) => { c.framing.rotate = +r; renderInspector(); })),
    slider({ label: "Zoom", min: 1, max: 4, step: 0.01, value: c.framing.zoom, fmt: (v) => `${v.toFixed(2)}×`, oninput: (v) => (c.framing.zoom = v) }),
    slider({ label: "Pan ↔", min: -1, max: 1, step: 0.01, value: c.framing.x, fmt: (v) => v.toFixed(2), oninput: (v) => (c.framing.x = v) }),
    slider({ label: "Pan ↕", min: -1, max: 1, step: 0.01, value: c.framing.y, fmt: (v) => v.toFixed(2), oninput: (v) => (c.framing.y = v) }),
    h("div", { class: "row" },
      h("button", { onclick: () => { Object.assign(c.framing, { zoom: 1, x: 0, y: 0 }); renderInspector(); } }, "Reset framing"),
      h("button", { onclick: () => { for (const o of p.clips) if (o !== c) o.framing = { ...c.framing }; } }, "Apply to all clips")
    ),
  ];
}
const sliderToSpeed = (v) => Math.round(0.5 * Math.pow(400, v / 100) * 10) / 10; // 0.5× … 200×
const speedToSlider = (s) => Math.round((Math.log(s / 0.5) / Math.log(400)) * 100);
const fmtSpeed = (s) => (s < 10 ? s.toFixed(1) : Math.round(s));

function paceView() {
  const auto = p.fit.mode !== "manual", cuts = p.fit.mode === "cuts";
  const shots = tl.segs.filter((s) => s.type === "clip").length;
  const hasArt = !!p.finalArt;
  return [
    h("div", { class: "card" },
      h("div", { class: "stat" }, "Total drawing time", h("b", {}, fmtDur(tl.srcTotal))),
      h("div", { class: "stat" }, "Video length", h("b", {}, `${tl.total.toFixed(1)}s`)),
      tl.autoSpeed && h("div", { class: "stat" }, "Timelapse speed", h("b", {}, `${fmtSpeed(tl.autoSpeed)}×`))
    ),
    tl.total > 60 && h("div", { class: "note warn" }, "Over 60 seconds: Instagram may not treat this as a Reel and older Shorts limits were 60s. Shorter usually holds attention better."),
    field("Length", choice({ cuts: "Jump cuts", auto: "Timelapse", manual: "Manual" }, p.fit.mode, (m) => { p.fit.mode = m; changed({ inspector: true }); })),
    auto && field("Target length",
      choice({ 15: "15s", 30: "30s", 45: "45s", 60: "60s" }, String(p.fit.target), (v) => { p.fit.target = +v; changed({ inspector: true }); })),
    auto && slider({ label: "Fine-tune", min: 6, max: 180, step: 1, value: p.fit.target, fmt: (v) => `${v}s`, oninput: (v) => { p.fit.target = v; changed(); } }),
    cuts && tl.srcTotal > 0 && tl.srcTotal < tl.procEnd - tl.procStart && h("div", { class: "note warn" }, `You have ${fmtDur(tl.srcTotal)} of footage for a ${tl.total.toFixed(0)}s video, so shots will play in slow motion. Add more footage or pick a shorter length.`),
    cuts && h("p", { class: "hint" }, `${shots} short shots picked evenly through your footage, in order, so people can actually see your hand working.`),
    cuts && slider({ label: "Shot length", min: 0.4, max: 6, step: 0.1, value: p.fit.shotLen, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { p.fit.shotLen = v; changed(); }, onchange: () => renderInspector() }),
    cuts && slider({ label: "Shot speed (at most)", min: 1, max: 16, step: 0.5, value: p.fit.cutSpeed, fmt: (v) => `${v}×`, oninput: (v) => { p.fit.cutSpeed = v; changed(); } }),
    cuts && toggle("Quick start (rapid shots, then slow down)", p.fit.ramp, (v) => { p.fit.ramp = v; changed({ inspector: true }); }),
    cuts && p.fit.ramp && slider({ label: "Rapid shot length", min: 0.25, max: 1.5, step: 0.05, value: p.fit.fastLen, fmt: (v) => `${v.toFixed(2)}s`, oninput: (v) => { p.fit.fastLen = v; changed(); } }),
    cuts && slider({ label: "Hold on the end of your footage", min: 0, max: 10, step: 0.5, value: p.fit.hold, fmt: (v) => (v ? `${v}s` : "off"), oninput: (v) => { p.fit.hold = v; changed(); } }),
    cuts && (p.music.url
      ? toggle("Cut on the music", p.music.snap, (v) => { p.music.snap = v; changed({ inspector: true }); })
      : h("div", { class: "note" }, "Add a song (left panel) and the cuts will land on its notes and its drop.")),
    cuts && toggle("Alternate wide shots and close-ups", p.fit.punch, (v) => { p.fit.punch = v; changed(); }),
    h("h3", { style: "margin:16px 0 8px" }, "Hook (first seconds)"),
    !hasArt && h("div", { class: "note" }, "Add the finished artwork (left panel) to open with it. Showing the result first, then how you got there, is the classic hook."),
    toggle("Open with the finished piece", p.hook.enabled, (v) => { p.hook.enabled = v; changed({ inspector: true }); }),
    p.hook.enabled && slider({ label: "Hook length", min: 0.5, max: 4, step: 0.1, value: p.hook.duration, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { p.hook.duration = v; changed(); } }),
    h("h3", { style: "margin:16px 0 8px" }, "Reveal (ending)"),
    toggle("End on the finished piece", p.reveal.enabled, (v) => { p.reveal.enabled = v; changed({ inspector: true }); }),
    p.reveal.enabled && field("Reveal style",
      choice({ swipe: "Swipe", fade: "Fade", flash: "Flash", compare: "Ref vs mine" }, p.reveal.style, (v) => { p.reveal.style = v; changed({ inspector: true }); })),
    p.reveal.enabled && p.reveal.style === "compare" && !p.reference && h("div", { class: "note" }, "Add a reference photo for this style."),
    p.reveal.enabled && slider({ label: "Reveal length", min: 1, max: 8, step: 0.1, value: p.reveal.duration, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { p.reveal.duration = v; changed(); } }),
  ];
}

function textView() {
  const ov = p.overlays;
  return [
    field("Text style", h("div", { class: "seg-btns" }, ...Object.entries(TEXT_STYLES).map(([k, s]) =>
      h("button", { class: p.style.text === k ? "on" : "", style: `font:${s.font.replace("{s}", 14)}`, onclick: () => { p.style.text = k; changed({ inspector: true }); } }, s.label)))),
    h("h3", { style: "margin:16px 0 8px" }, "Series title"),
    toggle("Big title over the opening shot", p.title.enabled, (v) => { p.title.enabled = v; changed({ inspector: true }); }),
    p.title.enabled && textField("Title", p.title.text, (v) => { p.title.text = v; changed(); }, { area: true, placeholder: "e.g. 30 days of drawing faces" }),
    p.title.enabled && textField("Small line under it", p.title.sub, (v) => { p.title.sub = v; changed(); }, { placeholder: "e.g. day 4" }),
    p.title.enabled && slider({ label: "Title stays for", min: 1, max: 8, step: 0.1, value: p.title.duration, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { p.title.duration = v; changed(); } }),
    p.title.enabled && slider({ label: "Title height", min: 0.12, max: 0.75, step: 0.01, value: p.title.y, fmt: (v) => `${Math.round(v * 100)}%`, oninput: (v) => { p.title.y = v; changed(); } }),
    p.hook.enabled && textField("Hook text", p.hook.text, (v) => { p.hook.text = v; changed(); }, { placeholder: "e.g. 10 hours in 30 seconds" }),
    p.reveal.enabled && textField("Reveal text", p.reveal.text, (v) => { p.reveal.text = v; changed(); }, { placeholder: "e.g. what do you think?" }),
    textField("Handle / watermark", ov.handle, (v) => { ov.handle = v; changed(); }, { placeholder: "@yourname" }),
    toggle("Time badge while drawing", ov.timeBadge, (v) => { ov.timeBadge = v; changed({ inspector: true }); }),
    ov.timeBadge && textField("Badge text", ov.timeText, (v) => { ov.timeText = v; changed(); }, { placeholder: `auto: ${fmtDur(tl.srcTotal)} → ${fmtDur(tl.procEnd - tl.procStart)}` }),
    h("h3", { style: "margin:16px 0 8px" }, "Captions"),
    h("p", { class: "hint" }, "Write your thoughts one per line and they'll be spaced through the video for you."),
    thoughtsBox(),
    slider({ label: "Caption size", min: 0.03, max: 0.11, step: 0.002, value: p.style.capSize, fmt: (v) => `${Math.round(v * 1000)}`, oninput: (v) => { p.style.capSize = v; changed(); } }),
    ...ov.captions.map((c) => h("div", { class: "card" },
      textField("", c.text, (v) => { c.text = v; changed(); }, { area: true }),
      h("div", { class: "row" },
        h("label", { class: "hint", style: "margin:0" }, "from", h("input", { type: "number", step: 0.1, min: 0, value: c.start.toFixed(1), onchange: (e) => { c.start = +e.target.value; changed(); } })),
        h("label", { class: "hint", style: "margin:0" }, "to", h("input", { type: "number", step: 0.1, min: 0, value: c.end.toFixed(1), onchange: (e) => { c.end = +e.target.value; changed(); } }))
      ),
      slider({ label: "Height", min: 0.15, max: 0.85, step: 0.01, value: c.y ?? 0.68, fmt: (v) => `${Math.round(v * 100)}%`, oninput: (v) => (c.y = v) }),
      h("div", { class: "row" },
        h("button", { onclick: () => seek(c.start + 0.05) }, "Go to"),
        h("button", { onclick: () => { ov.captions = ov.captions.filter((x) => x !== c); changed({ inspector: true }); } }, "Delete")
      )
    )),
    h("button", { class: "primary", style: "width:100%", onclick: () => {
      ov.captions.push({ id: uid++, start: +t.toFixed(1), end: +Math.min(tl.total, t + 2.5).toFixed(1), text: "new caption", y: 0.68 });
      changed({ inspector: true });
    } }, "＋ Caption at playhead"),
  ];
}

function thoughtsBox() {
  const box = h("textarea", { id: "thoughts", rows: 4, placeholder: "the eyes were too high, so I redrew them\nstill not sure about the nose\nmuch better" });
  box.value = p.overlays.captions.map((c) => c.text).join("\n");
  return h("div", { class: "field" }, box, h("button", { style: "margin-top:6px;width:100%", onclick: () => {
    const lines = box.value.split("\n").map((s) => s.trim()).filter(Boolean);
    const from = tl.procStart + (p.title.enabled ? p.title.duration + 0.3 : 0.5);
    const slot = Math.max(0.5, tl.procEnd - from) / Math.max(1, lines.length);
    p.overlays.captions = lines.map((text, i) => ({ id: uid++, text, y: 0.74, start: from + i * slot, end: from + i * slot + Math.min(slot * 0.9, Math.max(1.6, text.length * 0.075)) }));
    changed({ inspector: true });
  } }, "Spread through the video"));
}

function lookView() {
  const ov = p.overlays;
  const accents = ["#d98b4a", "#e2617a", "#6a9de2", "#8fb58a", "#b18ae2", "#f2c14e"];
  const bgs = ["#f4ede1", "#fbf8f3", "#1d1c1a", "#e7dccb", "#dfe7e4"];
  return [
    field("Format", h("select", { onchange: (e) => { p.format = e.target.value; changed(); } },
      ...Object.entries(FORMATS).map(([k, f]) => h("option", { value: k, selected: p.format === k }, f.label)))),
    field("Frame rate", choice({ 30: "30 fps", 60: "60 fps" }, String(p.fps), (v) => { p.fps = +v; changed({ inspector: true }); })),
    h("h3", { style: "margin:16px 0 8px" }, "Overlays"),
    toggle("Progress bar while drawing", ov.progress, (v) => { ov.progress = v; changed(); }),
    toggle("Reference in the corner", ov.refPip, (v) => { ov.refPip = v; changed({ inspector: true }); }),
    ov.refPip && slider({ label: "Show reference for", min: 0, max: 20, step: 0.5, value: ov.refSeconds, fmt: (v) => (v ? `${v}s` : "whole process"), oninput: (v) => { ov.refSeconds = v; changed(); } }),
    ov.refPip && textField("Reference label", ov.refLabel, (v) => { ov.refLabel = v; changed(); }, { placeholder: "e.g. reference" }),
    field("Accent colour", h("div", { class: "swatches" }, ...accents.map((c) =>
      h("button", { class: p.style.accent === c ? "on" : "", style: `background:${c}`, title: c, onclick: () => { p.style.accent = c; changed({ inspector: true }); } })))),
    field("Background (behind fitted footage)", h("div", { class: "swatches" }, ...bgs.map((c) =>
      h("button", { class: p.style.bg === c ? "on" : "", style: `background:${c}`, title: c, onclick: () => { p.style.bg = c; changed({ inspector: true }); } })))),
    h("h3", { style: "margin:16px 0 8px" }, "Colour"),
    h("p", { class: "hint" }, "Screen recordings and phone footage of paper often come out flat or blue. A little contrast and warmth helps."),
    slider({ label: "Brightness", min: 60, max: 150, value: p.look.brightness, fmt: (v) => `${v}%`, oninput: (v) => { p.look.brightness = v; changed(); } }),
    slider({ label: "Contrast", min: 60, max: 200, value: p.look.contrast, fmt: (v) => `${v}%`, oninput: (v) => { p.look.contrast = v; changed(); } }),
    slider({ label: "Saturation", min: 0, max: 200, value: p.look.saturation, fmt: (v) => `${v}%`, oninput: (v) => { p.look.saturation = v; changed(); } }),
    slider({ label: "Warmth", min: -100, max: 100, value: p.look.warmth, fmt: (v) => (v > 0 ? `+${v}` : v), oninput: (v) => { p.look.warmth = v; changed(); } }),
    h("div", { class: "row" },
      h("button", { onclick: () => { Object.assign(p.look, { brightness: 104, contrast: 112, saturation: 108, warmth: 18 }); changed({ inspector: true }); } }, "Paper fix"),
      h("button", { title: "Darkens faint pencil without blowing out the page", onclick: () => { Object.assign(p.look, { brightness: 78, contrast: 165, saturation: 90, warmth: 0 }); changed({ inspector: true }); } }, "Pencil lines"),
      h("button", { onclick: () => { Object.assign(p.look, { brightness: 100, contrast: 100, saturation: 100, warmth: 0 }); changed({ inspector: true }); } }, "Reset")
    ),
  ];
}

function musicView() {
  const m = p.music;
  if (!m.url) return h("div", { class: "empty" }, "Add a music file in the left panel (4 · Music). Only use tracks you have the rights to; both platforms mute or block copyrighted audio. Alternatively, export without music and add a track from the app's own library when you post.");
  return [
    h("div", { class: "card" }, h("b", {}, m.name)),
    slider({ label: "Volume", min: 0, max: 1, step: 0.01, value: m.volume, fmt: (v) => `${Math.round(v * 100)}%`, oninput: (v) => { m.volume = v; changed(); } }),
    toggle("Line the song up with the cuts", m.auto, (v) => { m.auto = v; changed({ inspector: true }); syncMusic(true); }),
    slider({ label: "Start the song at", min: 0, max: Math.max(1, musicEl.duration || 300), step: 0.05, value: m.offset, fmt: fmtClock, oninput: (v) => { m.auto = false; m.offset = v; changed(); syncMusic(true); } }),
    m.drop != null && h("div", { class: "note" }, `This song drops at ${fmtClock(m.drop)}.`),
    m.drop != null && h("button", { style: "width:100%;margin-bottom:12px", onclick: () => {
      m.auto = false;
      m.offset = Math.max(0, +(m.drop - tl.total * 0.47).toFixed(2)); // just before halfway
      changed({ inspector: true });
      seek(Math.max(0, m.drop - m.offset - 2));
    } }, "Put the drop mid-video"),
    slider({ label: "Fade in", min: 0, max: 4, step: 0.1, value: m.fadeIn, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { m.fadeIn = v; changed(); } }),
    slider({ label: "Fade out", min: 0, max: 6, step: 0.1, value: m.fadeOut, fmt: (v) => `${v.toFixed(1)}s`, oninput: (v) => { m.fadeOut = v; changed(); } }),
    h("p", { class: "hint" }, "Tip: skip the song's intro so the beat is already going when the hook ends."),
  ];
}

// ---------- recipes ----------
// Quiet process video: no text, rapid shots easing into slow ones, then a long look at the page.
function paintWithMe() {
  Object.assign(p.fit, { mode: "cuts", target: 24, shotLen: 1.4, cutSpeed: 1.5, punch: false, ramp: true, fastLen: 0.5, hold: 6 });
  Object.assign(p.overlays, { progress: false, timeBadge: false, refPip: false });
  p.title.enabled = p.hook.enabled = p.reveal.enabled = false;
  Object.assign(p.music, { snap: true, fadeIn: 0, fadeOut: 0.5 });
  for (const c of p.clips) c.framing.mode = "fill";
  tab = "pace";
  changed({ inspector: true });
}
function diaryStyle() {
  Object.assign(p.fit, { mode: "cuts", target: 30, shotLen: 2.5, cutSpeed: 3, punch: false, ramp: false, hold: 0 });
  Object.assign(p.style, { text: "diary", capSize: 0.048 });
  Object.assign(p.title, { enabled: true, text: p.title.text || "learning to draw faces", sub: p.title.sub || "part 1", duration: 3, y: 0.3 });
  Object.assign(p.overlays, { progress: false, timeBadge: false, refPip: true, refSeconds: 4, refLabel: "reference" });
  p.hook.enabled = false;
  Object.assign(p.reveal, { enabled: true, style: "fade", duration: 3, text: "" });
  for (const c of p.clips) c.framing.mode = "fill"; // full-frame footage, no blurred borders
  tab = "text";
  changed({ inspector: true });
}
$("recipes").replaceChildren(
  h("button", { class: "on", onclick: paintWithMe }, "Paint with me"),
  h("button", { class: "on", onclick: diaryStyle }, "Art diary"),
  ...Object.entries(RECIPES).map(([k, r]) => h("button", { onclick: () => {
    Object.assign(p.fit, { mode: "auto", target: r.target });
    p.title.enabled = false;
    p.hook.duration = r.hook;
    p.reveal.duration = r.reveal;
    p.hook.enabled = p.reveal.enabled = true;
    tab = "pace";
    changed({ inspector: true });
  } }, r.label))
);

// ---------- export ----------
const dlg = $("exportDlg");
$("exportBtn").onclick = async () => {
  if (!tl.segs.length) return toast("Add at least one drawing clip (or the finished artwork) first.");
  setPlaying(false);
  const signal = { cancelled: false };
  const bar = h("div");
  const label = h("p", { class: "hint" }, "Preparing…");
  const body = $("exportBody");
  body.replaceChildren(
    h("p", {}, `${FORMATS[p.format].w}×${FORMATS[p.format].h}, ${p.fps} fps, ${tl.total.toFixed(1)}s`),
    !canFastExport() && h("div", { class: "note warn" }, "This browser lacks WebCodecs, so export runs in real time. Chrome or Edge export faster and as MP4."),
    h("div", { class: "bar" }, bar),
    label,
    h("div", { class: "dlg-actions" }, h("button", { onclick: () => { signal.cancelled = true; dlg.close(); } }, "Cancel"))
  );
  dlg.oncancel = () => (signal.cancelled = true); // Esc
  dlg.showModal();
  exporting = true;
  try {
    const res = await exportVideo(p, (k, msg) => { bar.style.width = `${Math.round(k * 100)}%`; label.textContent = msg; }, signal);
    const url = URL.createObjectURL(res.blob);
    const name = `reelcut-${p.format.replace(":", "x")}-${Math.round(tl.total)}s.${res.ext}`;
    body.replaceChildren(
      h("p", {}, `Ready · ${(res.blob.size / 1e6).toFixed(1)} MB`),
      res.note && h("div", { class: "note warn" }, res.note),
      h("video", { src: url, controls: true, playsInline: true }),
      h("p", { class: "hint" }, "Upload as a Short (YouTube) or Reel (Instagram). Add trending audio in the app if you exported without music."),
      h("div", { class: "dlg-actions" },
        h("button", { onclick: () => dlg.close() }, "Close"),
        platformDownloads
          ? h("button", { class: "primary", onclick: async (e) => {
              try { await platformDownloads.save({ filename: name, data: res.blob }); e.target.textContent = "Saved ✓"; }
              catch (err) { if (err?.code !== "declined") toast(`Couldn't save: ${err?.message || err?.code || err}`); }
            } }, "Download")
          : h("a", { href: url, download: name }, h("button", { class: "primary" }, "Download"))
      )
    );
  } catch (e) {
    if (e.message === "cancelled") return;
    console.error(e);
    body.replaceChildren(h("div", { class: "note warn" }, `Export failed: ${e.message}`), h("div", { class: "dlg-actions" }, h("button", { onclick: () => dlg.close() }, "Close")));
  } finally {
    exporting = false;
    // videos were seeked by the exporter; let the preview resync
    syncVideos();
  }
};

// ---------- auto mode: drop a video, get an edit ----------
const simple = () => document.body.classList.contains("simple");
function setStep(step) {
  document.body.dataset.step = step; // start | work | done
  if (step === "done") renderAuto();
}
function setSimple(on) {
  document.body.classList.toggle("simple", on);
  $("modeBtn").textContent = on ? "Edit by hand" : "Auto edit";
  if (on) setStep(p.clips.some((c) => c.auto) ? "done" : "start");
}
function replay() {
  setPlaying(false);
  t = 0;
  setPlaying(true);
}

let autoSignal = null;
async function autoEdit(files) {
  files = files.filter((f) => f.type.startsWith("video/")).sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name));
  if (!files.length) return toast("That isn't a video file.");
  if (exporting) return;
  setPlaying(false);
  for (const c of [...p.clips]) removeClip(c);
  const bar = $("autoBar"), msg = $("autoMsg");
  bar.style.width = "0%";
  msg.textContent = "Opening your video…";
  setStep("work");
  const signal = (autoSignal = { cancelled: false });
  await addClips(files);
  const clips = p.clips.filter((c) => c.ready);
  if (!clips.length || signal.cancelled) return setStep("start");
  exporting = true;
  try {
    for (const [i, c] of clips.entries()) {
      c.auto = await analyseVideo(c.el, (k) => {
        bar.style.width = `${Math.round(((i + k) / clips.length) * 100)}%`;
        msg.textContent = k < 0.8 ? "Watching you draw…" : "Finding the best ending…";
      }, signal);
    }
  } catch (e) {
    if (e.message !== "cancelled") { console.error(e); toast(`Couldn't edit this one: ${e.message}`); }
    return setStep("start");
  } finally {
    exporting = false;
  }
  paintWithMe();
  Object.assign(p.style, { text: autoText, capSize: 0.056 });
  p.fit.hold = 5;
  p.fit.seed = 0;
  for (const c of clips) {
    c.in = c.auto.in;
    c.out = c.auto.out;
    reframe(c);
  }
  Object.assign(p.look, clips[clips.length - 1].auto.look);
  // don't stretch a short recording into slow motion
  const footage = clips.reduce((n, c) => n + clipSrcLen(c), 0);
  autoLength = footage < 36 ? Math.max(6, Math.round(footage / 1.5)) : 24;
  pickedLength = false;
  layText();
  changed({ media: true, inspector: true });
  setStep("done");
  replay();
}
function reframe(c) {
  const { w, h } = FORMATS[p.format];
  c.framing = frameDrawing(c.auto.box, c.auto.rotate, c.el.videoWidth, c.el.videoHeight, w, h, !!p.script.trim());
}

// Words on the video. The title and script survive a change of video.
let autoText = "label", autoLength = 24, pickedLength = false, textRoom = false;
function layText() {
  p.title.enabled = !!p.title.text.trim();
  Object.assign(p.title, { sub: "", duration: 2.5, y: 0.24 });
  const from = p.title.enabled ? p.title.duration + 0.1 : 0.4;
  // give the script time to be read, unless the length was chosen by hand
  if (!pickedLength) p.fit.target = clamp(Math.ceil(from + scriptTime(p.script) + 0.4), autoLength, 60);
  // captions go under the drawing, so make room when a script appears or goes
  const room = !!p.script.trim();
  if (room !== textRoom) {
    textRoom = room;
    for (const c of p.clips) if (c.auto) reframe(c);
  }
  p.overlays.captions = layScript(p.script, from, p.fit.target - 0.3);
}
function lengthPicker() {
  const footage = p.clips.reduce((n, c) => n + (c.ready ? clipSrcLen(c) : 0), 0);
  const need = Math.ceil(scriptTime(p.script) + (p.title.enabled ? 3 : 0.8));
  const sizes = [15, 24, 30, 45, 60];
  if (!sizes.includes(p.fit.target)) sizes.push(p.fit.target);
  $("autoLen").replaceChildren(...[
    choice(Object.fromEntries(sizes.sort((a, b) => a - b).map((s) => [s, `${s}s`])), String(p.fit.target), (v) => { pickedLength = true; p.fit.target = +v; layText(); changed(); lengthPicker(); replay(); }),
    need > p.fit.target && h("p", { class: "hint" }, `Your script takes about ${need}s to read, so the captions will go by fast. Shorten it or pick a longer video.`),
    footage < p.fit.target && h("p", { class: "hint" }, `You only filmed ${fmtDur(footage)}, so this length plays in slow motion.`),
  ].filter(Boolean));
}

function renderAuto() {
  const redo = (fn) => () => { fn(); changed({ inspector: true, media: true }); renderAuto(); replay(); };
  // typing pauses the preview on the words being typed
  const showWords = () => {
    setPlaying(false);
    const c = p.overlays.captions[p.overlays.captions.length - 1];
    seek(document.activeElement === scriptBox && c ? (c.start + c.end) / 2 : p.title.enabled || !c ? 1 : p.overlays.captions[0].start + 0.4);
  };
  const typed = () => { layText(); changed(); lengthPicker(); showWords(); };
  const titleBox = h("input", { type: "text", id: "autoTitle", value: p.title.text, placeholder: "e.g. drawing a skull, day 1", oninput: () => { p.title.text = titleBox.value; typed(); } });
  const scriptBox = h("textarea", { id: "autoScript", rows: 5, value: p.script, placeholder: "Paste or type what you want to say. It's split into captions and timed for you.", oninput: () => { p.script = scriptBox.value; typed(); } });
  $("autoDone").replaceChildren(...[
    h("button", { class: "primary big", onclick: () => $("exportBtn").click() }, "Save video"),
    h("button", { onclick: pickMusic }, p.music.url ? "Change song" : "Add a song"),
    h("p", { class: "hint", id: "songNote" }, songNote()),
    p.music.url && p.music.onsets.length > 0 && h("div", { class: "seg-btns" },
      (parts.length > 1 || !p.music.auto) && h("button", { onclick: redo(() => { p.music.part = p.music.auto ? p.music.part + 1 : 0; p.music.auto = true; }) }, p.music.auto ? "Try another part" : "Sync it again"),
      h("button", { onclick: redo(() => { p.music.auto = false; p.music.offset = 0; }) }, "Play from the start")),
    h("label", { class: "lbl", for: "autoTitle" }, "Title at the start"),
    titleBox,
    h("label", { class: "lbl", for: "autoScript" }, "Your script"),
    scriptBox,
    h("div", { class: "lbl" }, "Text style"),
    choice({ label: "Black box", diary: "White", sketch: "Handwritten" }, p.style.text, (v) => { autoText = p.style.text = v; changed(); renderAuto(); showWords(); }),
    h("div", { class: "lbl" }, "Length"),
    h("div", { id: "autoLen" }),
    h("div", { class: "lbl" }, "Not quite right?"),
    h("div", { class: "seg-btns" },
      h("button", { onclick: redo(() => { for (const c of p.clips) if (c.auto) { c.auto.rotate = (c.auto.rotate + 90) % 360; reframe(c); } }) }, "Turn it"),
      h("button", { onclick: redo(() => (p.fit.seed = Math.random() + 0.1)) }, "New cut"),
      h("button", { onclick: redo(() => {
        const plain = { brightness: 100, contrast: 100, saturation: 100, warmth: 0 };
        const isPlain = p.look.contrast === 100 && p.look.brightness === 100;
        Object.assign(p.look, isPlain ? p.clips[p.clips.length - 1].auto.look : plain);
      }) }, p.look.contrast === 100 && p.look.brightness === 100 ? "Fix colour" : "Original colour")
    ),
    h("button", { class: "ghost", onclick: () => { setPlaying(false); setStep("start"); } }, "Start with another video"),
  ].filter(Boolean));
  lengthPicker();
}
$("autoInput").onchange = (e) => { autoEdit([...e.target.files]); e.target.value = ""; };
$("autoCancel").onclick = () => { if (autoSignal) autoSignal.cancelled = true; };
$("modeBtn").onclick = () => { if (!exporting) setSimple(!simple()); };

// ---------- boot ----------
setSimple(true);
renderMedia();
renderTimeline();
renderInspector();
window.__reelcut = { p, get tl() { return tl; }, seek, addClips, autoEdit }; // handy for debugging
