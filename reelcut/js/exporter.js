// Export: frame-accurate rendering with WebCodecs + MP4 muxing.
// Each output frame seeks the source video to the exact time it needs,
// so a 3-hour recording can be squeezed into 30 seconds without the
// browser's 16x playback-rate ceiling. Falls back to real-time
// MediaRecorder capture where WebCodecs isn't available.

import { Muxer, ArrayBufferTarget } from "../vendor/mp4-muxer.mjs";
import { FORMATS, TEXT_STYLES, buildTimeline, renderFrame, wantedTimes } from "./engine.js";

export function seekVideo(v, time) {
  return new Promise((resolve) => {
    if (Math.abs(v.currentTime - time) < 0.0005 && v.readyState >= 2) return resolve();
    let done = false;
    const finish = (e) => {
      if (done) return;
      // a "seeked" left over from an earlier seek isn't ours
      if (e?.type === "seeked" && (v.seeking || Math.abs(v.currentTime - time) > 0.25)) return;
      done = true;
      v.removeEventListener("seeked", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => finish(), 4000);
    v.addEventListener("seeked", finish);
    v.currentTime = time;
  });
}

const musicCache = new Map();
export async function decodeMusic(url) {
  if (!musicCache.has(url)) {
    musicCache.set(url, (async () => {
      const buf = await (await fetch(url)).arrayBuffer();
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      try {
        return await ctx.decodeAudioData(buf);
      } finally {
        ctx.close();
      }
    })());
  }
  return musicCache.get(url);
}

/** Mix the music track (offset, volume, fades) into a buffer exactly `total` seconds long. */
export async function renderMusic(p, total, sampleRate = 48000) {
  if (!p.music.url) return null;
  const src = await decodeMusic(p.music.url);
  const len = Math.max(1, Math.ceil(total * sampleRate));
  const off = new OfflineAudioContext(2, len, sampleRate);
  const node = off.createBufferSource();
  node.buffer = src;
  const g = off.createGain();
  const v = p.music.volume;
  const fi = Math.min(p.music.fadeIn, total / 2), fo = Math.min(p.music.fadeOut, total / 2);
  g.gain.setValueAtTime(fi > 0 ? 0 : v, 0);
  if (fi > 0) g.gain.linearRampToValueAtTime(v, fi);
  g.gain.setValueAtTime(v, Math.max(fi, total - fo));
  g.gain.linearRampToValueAtTime(fo > 0 ? 0 : v, total);
  node.connect(g).connect(off.destination);
  node.start(0, Math.min(p.music.offset, Math.max(0, src.duration - 0.1)));
  return off.startRendering();
}

async function pickVideoCodec(W, H, fps) {
  const bitrate = fps > 30 ? 14_000_000 : 10_000_000;
  for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42003e", "avc1.640033"]) {
    const cfg = { codec, width: W, height: H, bitrate, framerate: fps, avc: { format: "avc" } };
    try {
      const r = await VideoEncoder.isConfigSupported(cfg);
      if (r.supported) return r.config;
    } catch {}
  }
  return null;
}

async function pickAudioCodec(sampleRate) {
  for (const [codec, mux] of [["mp4a.40.2", "aac"], ["opus", "opus"]]) {
    const cfg = { codec, sampleRate, numberOfChannels: 2, bitrate: 160_000 };
    try {
      const r = await AudioEncoder.isConfigSupported(cfg);
      if (r.supported) return { cfg: r.config, mux };
    } catch {}
  }
  return null;
}

export function canFastExport() {
  return typeof VideoEncoder !== "undefined" && typeof VideoFrame !== "undefined";
}

/**
 * @param p project
 * @param onProgress (fraction, label) => void
 * @param signal { cancelled: boolean }
 * @returns {Promise<{blob: Blob, ext: string, note?: string}>}
 */
export async function exportVideo(p, onProgress, signal) {
  // canvas text doesn't trigger web-font loading by itself
  await document.fonts?.load(TEXT_STYLES[p.style.text].font.replace("{s}", 40)).catch(() => {});
  return canFastExport() ? exportWebCodecs(p, onProgress, signal) : exportRealtime(p, onProgress, signal);
}

async function exportWebCodecs(p, onProgress, signal) {
  const { w: W, h: H } = FORMATS[p.format];
  const fps = p.fps;
  const tl = buildTimeline(p);
  const total = tl.total;
  const nFrames = Math.max(1, Math.round(total * fps));

  const vcfg = await pickVideoCodec(W, H, fps);
  if (!vcfg) return exportRealtime(p, onProgress, signal);

  const sampleRate = 48000;
  let audio = null, acodec = null;
  if (p.music.url && typeof AudioEncoder !== "undefined") {
    onProgress(0, "Mixing music…");
    acodec = await pickAudioCodec(sampleRate);
    if (acodec) audio = await renderMusic(p, nFrames / fps, sampleRate);
  }

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: "avc", width: W, height: H, frameRate: fps },
    audio: audio ? { codec: acodec.mux, numberOfChannels: 2, sampleRate } : undefined,
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  let encError = null;
  const venc = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => (encError = e),
  });
  venc.configure(vcfg);

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { alpha: false });

  // pause everything; we drive the videos by seeking
  for (const c of p.clips) c.el?.pause();

  for (let i = 0; i < nFrames; i++) {
    if (signal.cancelled) {
      venc.close();
      throw new Error("cancelled");
    }
    if (encError) throw encError;
    const t = i / fps;
    for (const [clip, st] of wantedTimes(tl, t)) await seekVideo(clip.el, st);
    renderFrame(ctx, p, tl, t);
    const frame = new VideoFrame(canvas, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
    venc.encode(frame, { keyFrame: i % (fps * 2) === 0 });
    frame.close();
    while (venc.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 4));
    if (i % 5 === 0) onProgress((i / nFrames) * 0.95, `Rendering frame ${i + 1} / ${nFrames}`);
  }
  await venc.flush();
  venc.close();

  if (audio) {
    onProgress(0.96, "Encoding audio…");
    const aenc = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (e) => (encError = e),
    });
    aenc.configure(acodec.cfg);
    const L = audio.getChannelData(0), R = audio.getChannelData(1);
    const block = 4096;
    for (let s = 0; s < audio.length; s += block) {
      const n = Math.min(block, audio.length - s);
      const data = new Float32Array(n * 2);
      data.set(L.subarray(s, s + n), 0);
      data.set(R.subarray(s, s + n), n);
      const ad = new AudioData({
        format: "f32-planar",
        sampleRate,
        numberOfFrames: n,
        numberOfChannels: 2,
        timestamp: Math.round((s / sampleRate) * 1e6),
        data,
      });
      aenc.encode(ad);
      ad.close();
    }
    await aenc.flush();
    aenc.close();
    if (encError) throw encError;
  }

  muxer.finalize();
  onProgress(1, "Done");
  const note = p.music.url && !audio ? "This browser can't encode audio, so the video was exported without music." : undefined;
  return { blob: new Blob([muxer.target.buffer], { type: "video/mp4" }), ext: "mp4", note };
}

/** Fallback: play the timeline in real time and record the canvas. */
async function exportRealtime(p, onProgress, signal) {
  const { w: W, h: H } = FORMATS[p.format];
  const tl = buildTimeline(p);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { alpha: false });
  const stream = canvas.captureStream(p.fps);

  let actx = null, music = null;
  if (p.music.url) {
    actx = new AudioContext();
    const buf = await renderMusic(p, tl.total, actx.sampleRate);
    const dest = actx.createMediaStreamDestination();
    music = actx.createBufferSource();
    music.buffer = buf;
    music.connect(dest);
    dest.stream.getAudioTracks().forEach((tr) => stream.addTrack(tr));
  }

  const mime = ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"].find((m) =>
    MediaRecorder.isTypeSupported(m)
  );
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 10_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));

  // prime the first frame
  for (const [clip, st] of wantedTimes(tl, 0)) await seekVideo(clip.el, st);
  renderFrame(ctx, p, tl, 0);
  rec.start(250);
  music?.start();
  const t0 = performance.now();
  await new Promise((resolve) => {
    const tick = () => {
      const t = (performance.now() - t0) / 1000;
      if (signal.cancelled || t >= tl.total) return resolve();
      const want = wantedTimes(tl, t);
      for (const [clip, st] of want) {
        const v = clip.el;
        if (!v.seeking && Math.abs(v.currentTime - st) > 0.02) v.currentTime = st;
      }
      renderFrame(ctx, p, tl, t);
      onProgress(t / tl.total, "Recording in real time (this browser lacks fast export)…");
      requestAnimationFrame(tick);
    };
    tick();
  });
  rec.stop();
  await stopped;
  actx?.close();
  if (signal.cancelled) throw new Error("cancelled");
  const type = mime || "video/webm";
  return { blob: new Blob(chunks, { type }), ext: type.includes("mp4") ? "mp4" : "webm" };
}
