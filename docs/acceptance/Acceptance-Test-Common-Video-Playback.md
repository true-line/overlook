# Acceptance Test: Common Video Playback

Issue: [#1529](https://github.com/true-line/overlook/issues/1529)
Contract: [ADR-0026](../adr/ADR-0026-Video-And-Animated-Media.md) §3–§7

## Automated evidence

`tests/dom/video-playback.test.tsx` checks that the native `play()` call sees
the source on the first click, replay, and retry, and that either an audio or
video capability rejection leaves the original unloaded. It reproduces the
source-ordering failure before the fix. A mocked player is not decoder evidence.
Pending play/resume interruptions from Pause remain ordinary paused state;
late failures from an earlier source or a closed viewer cannot publish an error.

`tests/dom/device-capabilities.test.tsx` reproduces delayed HEVC discovery with
PCM audio, updates both a mounted grid and viewer, bounds shared work across
10,000 reads, and keeps unsupported codecs refused. It covers a rejected
discovery request and a later viewer subscription without retry timers.
Screen-reader refusal announcements wait for settled discovery and recheck the
live verdict after subscriptions refresh; genuinely unsupported media still
announces its limitation.

`tests/e2e/video-playback.spec.ts` imports real synthetic H.264/AAC and H.264/PCM
QuickTime fixtures, then asserts decoded width, playback time, and decoded audio
bytes through encrypted `overlook-full://` delivery on first play, plus replay.
Each scenario captures all decoded properties in one browser evaluation and
retains those exact first-play/replay snapshots in `decoded-video-and-audio.json`.
Replay waits for source removal and the explicit big Play control.
The runtime and platform in the CI run delimit this evidence. It does not
establish HEVC support in a signed macOS package.

## Signed macOS / affected-device check

Record the package version, commit, macOS version, hardware, and results.

1. Import `tests/fixtures/video/playable-h264-aac.mov` and
   `playable-h264-pcm.mov` and `platform-hevc-aac.mov`, then representative
   iPhone H.265/AAC and H.265/PCM originals.
   Confirm signature-derived container and stream facts in Inspector.
2. Open each video. Nothing plays or loads the viewer's original until Play.
   One click must start playback with audio, advancing time and decoded video.
3. Pause/resume, seek, let playback end, then replay with one click. Close or
   page away while playing: playback stops and the previous video is removed.
4. Verify the original export hashes match their sources. Lock and protected
   album boundaries must retain their existing authorization behavior.
5. If preserved-only appears, capture **both** video and audio capability
   verdicts in this Electron runtime; Apple Photos success alone does not tell
   which verdict Overlook rejected. Do not claim the source-ordering fix
   resolves a pre-play capability rejection without this evidence.

## Capability initialization

The renderer shares one bounded asynchronous decoder-discovery request when an
early negative appears. The request uses a small builtin H.264 configuration:
Chromium can short-circuit an HEVC query against its still-empty supplemental
profile cache. After discovery settles, the actual target MIME/codec strings
are probed again; the warm-up answer cannot authorize HEVC, PCM, or any other
codec. A new viewer subscription also refreshes cached negatives, so a failed
discovery request cannot freeze a later viewer. Positive results remain cached;
there is no per-tile asynchronous queue or retry timer.

The mechanism follows Chromium's
[MediaCapabilities implementation](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/modules/media_capabilities/media_capabilities.cc)
and [supplemental decoder cache](https://chromium.googlesource.com/chromium/src/+/main/media/base/supported_types.cc).

Media dimensions are container probe facts. File dimensions are decoder-verified
under ADR-0006; a pending verification label is not itself a codec verdict.

## Fixture provenance

The MOV fixtures are synthetic test patterns with generated sine-wave audio,
created with the development machine's FFmpeg CLI. No media tooling is added to
the shipped application. Commands and hashes are recorded in
[`tests/fixtures/video/README.md`](../../tests/fixtures/video/README.md).
