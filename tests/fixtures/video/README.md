# Synthetic playback fixtures

These three two-second QuickTime files contain only generated test-pattern pixels and
a generated 440 Hz tone. They contain no user media. Generated for #1529 with
FFmpeg; the application does not depend on that tool. Fixture content is covered
by the repository license.

```sh
ffmpeg -f lavfi -i testsrc2=size=96x64:rate=15 \
  -f lavfi -i sine=frequency=440:sample_rate=44100 -t 2 \
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -c:a aac \
  -movflags +faststart -map_metadata -1 playable-h264-aac.mov
ffmpeg -f lavfi -i testsrc2=size=96x64:rate=15 \
  -f lavfi -i sine=frequency=440:sample_rate=44100 -t 2 \
  -c:v libx264 -profile:v baseline -pix_fmt yuv420p -c:a pcm_s16le \
  -movflags +faststart -map_metadata -1 playable-h264-pcm.mov
ffmpeg -f lavfi -i testsrc2=size=96x64:rate=15 \
  -f lavfi -i sine=frequency=440:sample_rate=44100 -t 2 \
  -c:v libx265 -x265-params pools=1:frame-threads=1:log-level=error \
  -tag:v hvc1 -pix_fmt yuv420p -c:a aac \
  -movflags +faststart -map_metadata -1 platform-hevc-aac.mov
```

SHA-256:

| File | Hash |
| --- | --- |
| playable-h264-aac.mov | d7c4691c9e3b3f3bdea464eedb956a08f8f8881bca9896cab24df00fa93fc5e3 |
| playable-h264-pcm.mov | 4a42b5a5b1becbf09d57070f8bd8a64ce67b811f68988b81c046d64afed1d371 |
| platform-hevc-aac.mov | d7bf33405771b8c8e4a7add06043bb06cd1dd0113b688098db33ef246d2faf57 |

All have real decodable samples and AAC or PCM audio, unlike the structural box-only
fixture built by `video-media.spec.ts`. HEVC decoding remains device-dependent;
the H.264 regression executes real encrypted playback in CI.
