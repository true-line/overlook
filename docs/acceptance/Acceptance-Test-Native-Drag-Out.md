# Native Drag-Out Safety Acceptance Test

Issues: [#796](https://github.com/true-line/overlook/issues/796), [#1027](https://github.com/true-line/overlook/issues/1027),
[#1028](https://github.com/true-line/overlook/issues/1028), [#1137](https://github.com/true-line/overlook/issues/1137)

Signed macOS packages use the AppKit drag session introduced by #1028. The
[signed desktop test](https://github.com/true-line/overlook/issues/1137#issuecomment-7426821690)
confirmed delivery of a Baked JPEG with Privacy settings enabled.

Main uses the **public export plan** for unidentified drag recipients. An
original promise requires Public permission for every potentially embedded
field, including title, description, tags, capture time, camera, lens, and
location. Null extraction fields cannot establish that a file lacks metadata.
When a field is withheld, a supported photo is promised as a **Baked JPEG**
and the notice names the fields withheld by Privacy settings. Baked applies
the renderable edits and omits metadata and sidecars. A privacy-blocked item
with no Baked output prevents an external drag for that selection.

## Automated contract

- Begin a drag on one selected ordinary photo and on a multi-selection. Confirm plaintext is not opened until a receiver accepts an individual file promise.
- Confirm duplicate names receive deterministic numbered suffixes and the private Overlook selection payload remains present for internal album drops.
- Confirm missing, deleted, protected/migrating, locked, malformed, and oversized selections produce no promise.
- Confirm offloaded originals use verified ephemeral custody, release it after the promise settles, and never become durable as a side effect.
- Cancel or lock during materialization. Confirm the stream aborts, partial output is removed, native promises fail, and library shutdown waits for release.
- In the materialization harness, make location Private and drag the EXIF GPS
  fixture. Expect a Baked JPEG promise with no source opened until a receiver
  accepts it. The notice names Precise location, the JPEG has no EXIF, IPTC,
  or XMP, and album-drag data remains present. Repeat with withheld capture
  time, camera, and lens, and with a null extraction record or Shared override.
- Mix an allowed original with a Baked photo that would have the same output
  name. Verify separate promises with the correct types and disambiguated names.
  A video whose required fields are withheld still uses the internal album drag.
- With all potential export fields Public, accept a promise and confirm byte-exact
  output and lazy custody release. Activity records `photo.exported` with field
  names authorized by the Public plan only, without claiming byte-inspection
  findings: no GPS values, camera
  strings, filenames, paths, content hashes, or custody details.
- Narrow library or photo policy after advertisement, while opening offloaded
  custody, and during streaming. Confirm current policy is recomputed in main,
  withheld bytes are refused, partial output is removed, custody is released,
  and no successful crossing is recorded. Repeat after lock, protected
  migration, deletion or source replacement.
- Main chooses the original or Baked format. Native-drag IPC grants neither
  shared-recipient trust nor operation widening.

`tests/native-drag/*` proves the planner/materializer and bridge eligibility
contracts. `tests/e2e/native-drag-out.spec.ts` exercises real app import,
the privacy notice and Baked materialization through **TestNativeDragBridge**. Neither
enters the signed AppKit session initiation path or satisfies #1028's evidence
gate. Automated materialization evidence does not close #1137's remaining
native-session acceptance.

## Signed packaged macOS safety check

1. In a signed/notarized build, click an ordinary photo and begin dragging it without leaving the Overlook window. Repeat rapidly in grid and list views. Confirm the app remains responsive and does not terminate.
2. Move ordinary photos between Overlook albums. Confirm the existing internal copy/move semantics remain intact and cancelled drags release their visual state.
3. Drop photos onto the desktop and into Finder, Safari/Chrome, Mail, and Preview. Confirm each receiver gets the promised image and Overlook remains responsive.
4. Repeat with one selected photo, a multi-selection, an offloaded photo, and while locking Overlook. Confirm canceled deliveries leave no plaintext scratch or partial receiver file.
5. Drag files from Finder into Overlook and drop a recovery key on its declared target. Confirm these independent inbound paths remain responsive.
6. Open the photo grid, switch to a Moodboard, and move a placement by 1 to 4 points. Confirm the placement follows the pointer.

## Signed initiation evidence

The [signed probe results](https://github.com/true-line/overlook/issues/1028#issuecomment-7422770817)
record repeated native sessions and Escape cancellation on an Apple Silicon Mac.

### Run the signed initiation probe

Run the Package workflow for the reviewed commit with `native_drag_probe`
enabled. The signed `overlook-macos-drag-probe` artifact includes the probe.
Ordinary packages
exclude the native probe entry point and reject its launch flag.
Unzip the macOS artifact to a separate directory. From the directory containing
`Overlook.app`, verify the signature and launch the probe.

```sh
codesign --verify --deep --strict --verbose=2 ./Overlook.app
spctl --assess --type execute --verbose=2 ./Overlook.app
./Overlook.app/Contents/MacOS/Overlook --overlook-native-drag-probe 2>&1 | tee ~/Desktop/overlook-drag-probe.log
```

The probe opens a dedicated Electron window with a temporary profile. The
AppKit surface sends synthetic pasteboard data. The Chromium control runs an
ordinary HTML drag in the upper part of the same window.

1. Drag within the AppKit surface window ten times. Release the mouse over the
   window each time. Repeat another ten times, using Escape during the drag
   and then releasing the mouse.
2. Between native attempts, click the Chromium control. Drag the control
   within the window several times as well. The mouse should stay responsive.
3. Close the window. Attach the trace to #1028 with the Package run link,
   macOS version, and any failure or pointer state you observed.

For each initiated AppKit attempt, the trace should show the left-mouse-dragged
threshold event (`eventType: 6`) and the original left-mouse-down event passed
to AppKit (`eventType: 1`, with the same event number as `mouse-down`). Expect
one `session-began` and one `session-ended` with
`operation: 0` for release without a receiver or cancellation. The session may
begin before the native start call returns. Chromium should log `dragstart` and
`dragend` only while using the control. A refusal, exception, missing end,
duplicate start, or stuck pointer is evidence to investigate before proceeding.

### Test real drops in a signed build

Use the signed release or a signed Package workflow artifact. Enable
`native_drag_probe` when you need the native event trace. Quit any running
Overlook instance and launch the extracted app in its ordinary photo-library mode.

```sh
./Overlook.app/Contents/MacOS/Overlook 2>&1 | tee ~/Desktop/overlook-photo-drag.log
```

1. Create a test library with **File → New Library…** and import a disposable
   JPEG or PNG. In that library's disclosure settings, set all original-export
   fields to Public for the permitted-drop checks.
2. Drag the photo from the grid to the desktop. Open the resulting file in
   Preview and confirm that it is the original image. Repeat with multiple
   photos, then test a browser upload target and a native app such as Mail.
3. Drop the test photo on an Overlook album. Repeat with a photo from an
   existing album and confirm that the add/move choice still works. Repeat
   in list and feed views.
4. Start and release inside the grid several times. Cancel several more
   drags with Escape while holding the button. Check that the next click
   and drag still work, including after a rapid release and new press.
   Put the Mac to sleep, wake it, and repeat a desktop drop without restarting Overlook.
5. Set Precise location to Private and drag the GPS photo onto the desktop.
   Verify that the notice names the privacy setting and that Finder receives a
   Baked JPEG without the source metadata. Repeat with an iPhone HEIC, which
   uses the macOS decoder's bounded preview for its Baked output. Check that
   an internal album drop still works. Repeat the protected, offloaded and lock-revocation cases in
   [Automated contract](#automated-contract).

The candidate logs `overlook-photo-drag:` entries. A successful external
drop should include `session-began`, `session-ended`, and a completed file
promise for each accepted item. Cancellations and internal drops should have
no file-promise requests. Record the Package run, macOS version, receiver
results, and any unexpected pointer or album behavior in #1028. Signed
receiver evidence is also required for #1137.
