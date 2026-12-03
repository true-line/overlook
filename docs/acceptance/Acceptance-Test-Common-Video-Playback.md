# Acceptance Test: Common Video Playback

Issues: [#1529](https://github.com/true-line/overlook/issues/1529), [#1532](https://github.com/true-line/overlook/issues/1532)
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
QuickTime fixtures plus VP9/Opus and AV1/Opus in both MP4 and WebM, then asserts decoded width, playback time, and decoded audio
bytes through encrypted `overlook-full://` delivery on first play, plus seek and replay. Two additional scenarios seed unknown audio in the synthetic MP4 catalog rows, invoke the shared Retry repair action, verify corrected facts and an unchanged original hash, then decode video and audio.
Each scenario captures all decoded properties in one browser evaluation and
retains those exact first-play/replay snapshots in `decoded-video-and-audio.json`.
Replay waits for source removal and the explicit big Play control.
The runtime and platform in the CI run delimit this evidence. It does not
establish HEVC support in a signed macOS package.

## Signed macOS / affected-device check

Record the package version, commit, macOS version, hardware, and results.

1. Import the VP9/Opus and AV1/Opus MP4/WebM fixtures and representative larger files (including 4K/60 where used). Confirm every video and audio stream in Inspector. Then import `tests/fixtures/video/playable-h264-aac.mov` and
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

## Existing MP4 facts and repair bounds

The ISO-BMFF Opus sample-entry identifier is case-sensitive `Opus` (the older
lowercase alias remains recognized). MP4 Opus asks this runtime about
`audio/mp4; codecs="opus"`; WebM support cannot authorize MP4 or QuickTime.
An unknown stream still prevents playback, and Inspector now retains its row
as **Unknown codec**. The MP4 viewer offers the existing **Retry repair** command
with an explanation about missing stream facts, rather than blaming VP9/AV1.

For an existing local MP4 with unknown/incomplete stream facts, invoke Retry
repair without reimporting. Verify Opus appears if it is actually present,
then play, seek, and replay. A truly unknown track stays refused. Offloaded,
locked, deleted, or protected/invisible items cannot enter this repair; restore
or return authorized custody first. Lock or switch libraries during the read:
no stale facts may be published. No original, edit, user metadata, coverage
choice, or sibling is changed, and no remote original is downloaded.

Explicit repair shares the serialized poster queue. It reads the local
chunk-authenticated stream, retains at most 32 MiB of `ftyp`/`moov` metadata
(with temporary parser buffers and the existing bounded envelope buffers),
skips sample payload without retaining it, and stops at the first complete
`moov`. A trailing `moov` is subject to a 512 MiB sequential scan cap, 512 root
boxes, and a 10-second cancellable deadline. Missing/truncated boxes, malformed
sizes, metadata/scan/count limits, missing keys, and cancellation preserve the
old refusal; repair does not claim a whole-original integrity scrub. Metadata
publication rechecks current custody, source identity and existing facts; a
poster decode miss does not hide successfully repaired stream facts. Normal
startup adds no media-fact scan. Unit tests inject stalled streams and each
admission transition. These bounds can leave very large trailing-`moov` files
unrepaired; they do not justify guessing the audio codec.

Hosted decoding proves these synthetic streams work in that CI runtime. Signed
macOS/Windows capability support and smooth high-resolution/high-frame-rate
playback require actual device evidence; neither `canPlayType` nor a 96×64
fixture measures 4K60 performance.

A completed recheck records its parser revision and original content hash in
local inspection provenance. A confirmed unknown stream remains refused but no
longer offers the same repair; the viewer explains that the original was checked
and is preserved. The router/IPC returns `unchanged` for this terminal case.
Stale Opus and old incomplete facts that a recheck completes return `repaired`,
including when an existing poster remains usable but new poster capture misses.
Incomplete/budget/malformed/cancelled reads do not record completion. Source
replacement or a later parser revision invalidates provenance. The marker is
excluded from the v1 Image Trail block, so its portable schema does not expand.

The 32 MiB retained-metadata cap is tested at one byte below, exactly at, and one
byte above its boundary. Structural sample-table sizing for three hours at
60 video samples/s plus 50 Opus packets/s creates about 9.5 MB of `stsz`/`stco`
tables alone, demonstrating why the initial 2 MiB cap was too small. The import
path already buffers its input; the repair still bounds its own allocation.
This is structural sizing evidence, not a decoded multi-hour playback test.
The scan/time caps still apply, and larger metadata remains safely refused.
