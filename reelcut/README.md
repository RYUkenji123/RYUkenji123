# Reelcut

A browser video editor made only for drawing videos: turn long drawing recordings into 15–60 second Shorts, Reels and TikToks.

Everything runs in the browser. Nothing is uploaded; there's no server and no account.

## The format it builds

1. **Hook**: open on the finished piece with a line of text ("wait for it…").
2. **Process**: your recordings as a timelapse, sped up automatically so the whole video lands on your target length. A time badge ("6 hrs → 25 sec"), a progress bar and your reference in the corner keep it watchable.
3. **Reveal**: end on the finished piece with a swipe, fade, flash or reference-vs-mine split.

## Auto edit

The first screen: drop in a drawing video and it edits itself. It samples about 60 small frames and works out

- **which way is up**, from the side the arm comes in on
- **the crop**, from where new lines appear on the paper
- **the shots**, from when the hand is drawing
- **the ending**, from the last stretch with nothing moving
- **the colour**, from how bright the paper is and how faint the lines are

Add a title and paste a script: it is split into short captions, timed to reading speed, and the video gets longer (up to 60s) if the script needs it.

Add a song and it lines itself up: every possible start is scored on how many hits land on cuts, how loud that part is and whether the drop falls mid-video, then each cut is nudged onto the nearest strong hit.

The result uses the Paint with me rhythm below. *Turn it*, *New cut* and *Original colour* fix a wrong guess; *Edit by hand* opens the full editor with the same project.

## Paint with me style

No text at all: a run of half-second shots, easing into longer ones, then about six seconds on the finished page (film that last). Add a song and the cuts land on its notes, with one exactly on the drop. The rhythm is adjustable under Pacing.

## Art diary style

A quieter alternative, one tap in the top bar: full-frame footage in short jump cuts, a large serif series title over the opening shot, the reference shown for a few seconds after the title, and small captions with your thoughts. Type the thoughts one per line and they are spaced through the video. No badges or progress bar.

## Features

- Several clips in order, each with trim, rotation, fill/fit framing (blurred backdrop for landscape footage), zoom and pan. Drag on the preview to reposition.
- "Fit to length": 15 / 30 / 45 / 60 s or any length; speed is computed for you. Or set per-clip speeds (0.5×–200×) yourself.
- Text in 4 styles (Sketchbook, Clean, Editorial, Sticker): hook, reveal, handle and timed captions.
- Colour fixes for flat or blue footage of paper (brightness, contrast, saturation, warmth).
- Music track with offset, volume and fades.
- Safe-zone guides showing where Shorts/Reels put their buttons and captions.
- 9:16, 4:5 and 1:1 output at 1080 px, 30 or 60 fps.
- Settings (not media) are remembered between visits.

## Export

In Chrome and Edge (and other browsers with WebCodecs), export renders frame by frame. Every frame seeks the recording to the exact moment it needs, so a 3-hour recording becomes a 30-second video without dropped frames, and the result is an H.264 MP4 with AAC or Opus audio, ready to upload. Browsers without WebCodecs fall back to recording the preview in real time (MP4 or WebM, depending on the browser).

## Running it

It's a static site, but ES modules need to be served over HTTP (opening `index.html` from disk won't work):

```bash
cd reelcut && python3 -m http.server 8080
```

Then open http://localhost:8080. Any static host (GitHub Pages, Netlify, Render static site) works too.

## Files

```
index.html, style.css
js/engine.js     timeline model and frame renderer (shared by preview and export)
js/exporter.js   WebCodecs + MP4 export, MediaRecorder fallback, music mixdown
js/beats.js      note, loudness and drop detection for cutting on the music
js/auto.js       works out the edit by watching the footage
js/app.js        editor UI
vendor/          mp4-muxer 5.2.2 (MIT)
```
