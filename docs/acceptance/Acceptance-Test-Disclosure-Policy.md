# Acceptance test — Disclosure classes (#509)

**Disclosure** (Settings ▸ Privacy) lists every classifiable metadata field
with its class. The rules are
[ADR-0032 §6](../adr/ADR-0032-Sharing-And-End-To-End-Encrypted-Collaboration.md):
**Private** never crosses a disclosure boundary, **Shared** may cross to a
named, authorized recipient (a folder you choose, Apple Photos, a keyed LLM
provider, a paired peer), **Public** may cross to an unauthenticated
destination. Local use is not disclosure — a private field stays indexed,
searchable and actionable on this device. Nothing defaults to Public;
precise location, ratings and face data default to Private; the rest
(title, description, tags, capture time, camera, lens, provenance evidence,
comments) default to Shared. The **Always private** list — key material and
references, recovery state, blob addresses and content hashes,
protected-album existence, app-lock state, provider credentials, custody and
coverage state, biometric-derived data, diagnostics identifiers, participant
device secrets — cannot be reclassified by any preference at any scope.

Scope resolves library → collection → photo → operation: any level may
narrow; widening takes an explicit action at that level and is never
inherited downward. The policy is one shared module
(`src/shared/disclosure/policy.ts`); main compiles the **disclosure plan**
for every crossing and builds the payload from the plan. Operation widening
requires a main-issued consent capability; renderer intent alone cannot widen
disclosure. Fields that travel inside the original bytes (capture time,
camera, lens, location) cannot be filtered per field: an Original export or
a Send to Apple Photos that would carry a withheld embedded field is refused
until the field is included for that one operation (recorded in Activity by
field name) or the export is Baked. Retained source XMP is inspected separately:
its title, description, keywords, GPS, capture time, camera and lens use the
same plan, including when absent from the photo record. Withheld source fields
refuse the batch before output. Stored companions remain byte-identical.
Backup is not a disclosure boundary.
Policy changes and per-operation widening reach Activity by field name and
class only — never a value.

Automated recovery coverage: `tests/backup/disclosure-manifest.test.ts`,
`tests/backup/disclosure-recovery.test.ts` and `tests/disclosure/consent.test.ts`
(strict schema, round trips, partial recovery, legacy fallback, cloud choices,
received-policy consent invalidation, delete-review policy retention, complete
native difference pages and already-open Settings refresh).

Automated coverage: `tests/e2e/disclosure.spec.ts`,
`tests/e2e/import-flow.spec.ts`, `tests/e2e/photokit.spec.ts` (native affirmative
consent simulated in main),
`tests/disclosure/policy.test.ts` (defaults, scope resolution, the plan,
boundaries that carry nothing), `tests/disclosure/source-xmp.test.ts`,
`tests/disclosure/source-consent.test.ts`,
`tests/dom/source-sidecar-preview.test.tsx` (bounded XML, actual sidecar findings,
source-only GPS, unknown/malformed refusal, consent/content bindings and Edits/None),
`tests/disclosure/consent.test.ts`,
`tests/disclosure/export-consent.test.ts` and
`tests/photo-kit/photo-kit-ipc.test.ts` (main-owned consent, direct widening
refusal, one-time use, replay/concurrent reuse, binding mismatches and lifecycle
invalidation at both export adapters), `tests/db/disclosure.test.ts` (migration
37, the repository's fail-safe parsing, the service's activity records),
`tests/export/export-engine.test.ts › disclosure classes`,
`tests/photo-kit/photo-kit-service.test.ts › withholds a private embedded
field`, `tests/file-provider/file-provider-service.test.ts › mounts the
capture time`, `DisclosureSettings.stories.tsx › Defaults / Preview`.

## Steps

1. Launch with `OVERLOOK_SEED=4`. Open Settings ▸ Privacy. **Expected:** a
   **Disclosure** section listing Title, Description, Tags, Capture time,
   Camera, Lens, Provenance evidence, Precise location, Ratings, Face data
   and Comments, each with a Private / Shared / Public selector; Precise
   location, Ratings and Face data read **Private**, every other field
   **Shared**, none **Public**. The section ends with an **Always private** list that has
   no controls.
2. Set **Capture time** to **Private**. **Expected:** the row updates
   immediately; Activity shows "Changed a disclosure class" with the field
   name and the classes, and nothing else.
3. Relaunch and reopen Settings ▸ Privacy. **Expected:** Capture time is
   still Private.
4. Select one photo → **Export**. **Expected:** the dialog shows **What
   leaves** section before the destination controls: a **Destination**
   choice set to **Named recipient** (its hint says Shared and Public fields
   cross), one row per field present in the selection with a neutral class
   badge (lock for Private, people for Shared, globe for Public), how many
   photos it crosses for and a sample value, and a note that capture time is
   embedded in the original bytes. Because capture time is private and the
   payload is Original, a notice says the originals cannot leave, a screen
   reader hears "The originals can’t leave while Capture time is withheld."
   (politely, not as an alert), and **Export 1 photo** is unavailable with
   "Include the withheld field, or export Baked." under the footer.
   With **Original + XMP** and **Metadata: Source**, the retained-sidecar section
   names each file, the fields actually found and permitted values, and which
   fields are withheld. It does not promise that companions travel unfiltered.
   Separately import a JPEG without GPS alongside an XMP containing
   `exif:GPSLatitude`/`GPSLongitude`: with Precise location Private, Source export
   is blocked even though the original carries no GPS, and no destination file
   is written. Include Precise location and affirm main's native consent prompt:
   the exact source sidecar exports once, and its encrypted stored copy is
   unchanged. A sidecar containing only permitted title/keywords does not require
   location widening merely because location is Private.
   Unknown formats are named as uninspectable and may contain any withheld
   export field; all such fields must be allowed before they cross, with
   explicit main-owned consent for operation widening of unknown values.
   Malformed, unreadable, unverified or oversized (over 5 MiB) companions refuse
   Source export even after widening. **Metadata: Edits/None**, **Original only**
   and **Baked** omit retained source companions; their preview has no source
   findings and omitted companions cannot block them.
   Preview inspection also has a 32 MiB aggregate budget; excess companions are
   marked unavailable with a request to select fewer photos or omit source
   metadata. This limit cannot be bypassed by widening.
   A valid XMP with unclassified metadata (for example `xmp:Rating`,
   `exif:UserComment` or MWG face regions) names those properties and refuses
   Source even when every supported export field is allowed. Widening those
   fields cannot authorize outside-boundary metadata. Choose **Edits/None** to
   omit richer source packets; stored source remains unchanged.
5. Tick **Include Capture time in this export**. **Expected:** the warning
   clears, the row reads "1 photo of 1", the button enables after choosing a
   folder. Passive previews do not prompt or authorize widening. Click Export.
   **Expected:** main opens a native confirmation naming the selection, export
   boundary/destination class, payload and metadata mode, every field's exact
   value and whether it crosses, the widening fields and the effect of declining.
   Cancel is the default. Cancel: no file lands and the options remain available.
   Click Export again and confirm **Include for this export**: the file lands;
   Activity's export record names `disclosureWidened: captureTime`, with no values
   or token. Its `disclosureClass` is the chosen destination class (the audit
   field contains no path); PhotoKit also records `recipientKind: apple-photos`.
   Reopen Export: the checkbox and consent do not persist.
6. Reopen Export, switch the payload to **Baked**. **Expected:** no warning
   even without the checkbox — a baked payload carries no embedded metadata.
7. Choose **Public** as the destination. **Expected:** its hint says only
   Public fields cross, and every row
   reads **Withheld** (nothing defaults to Public); with a Baked payload the
   export still runs and the file carries no title, tags or EXIF.
8. On macOS with Photos authorized, set Precise location to Private (the
   default), import a photo that has GPS, select it → **Send to Apple
   Photos**. **Expected:** the item fails with "Withheld by disclosure
   policy: location"; tick **Include Precise location**, click Export and confirm
   the main-owned native prompt naming Apple Photos and the GPS value. It
   transfers once. Cancel the prompt on a second attempt: nothing transfers.
9. Enable the read-only File Provider on an album. **Expected:** in Finder
   each file's date is the capture time while Capture time is Shared, and
   the import date after it is set to Private.
10. Ask the assistant (Settings ▸ AI) about a photo. **Expected:** the
    request carries the image and the question only — no title, location,
    camera or capture time in the request body, regardless of class.
11. Change a library field (for example title) to Private and set both a
    collection and a photo override, including an explicit widening. Back up,
    then recover into a fresh profile using only the recovery bootstrap and
    manifest. **Expected:** Settings ▸ Privacy ▸ Disclosure shows the saved
    library classification; the collection/photo editors and export preview
    resolve exactly the saved overrides, including their explicit-widening flags.
    Repeat with a scoped item and a verified-only recovery: unavailable rows
    lose only their own overrides; retained rows keep theirs. Sync a second
    device, change disclosure settings concurrently, and choose local/cloud:
    the complete chosen configuration survives the next sync and fresh restore.
    Schema-18 manifests with missing/invalid policy or dangling/duplicate
    overrides are refused before activation. Older manifests have no policy
    evidence: fresh recovery starts with every field Private and no overrides,
    which Settings can explicitly change. An older cloud writer cannot erase
    known policy. Ordinary new libraries retain the §6 defaults. Consent tokens
    issued before a received policy/override change become invalid; no operation
    capability is backed up or restored. Keep Privacy Settings open during a
    received policy change: the displayed class must refresh, and older reads or
    save replies must not overwrite it. In delete review, keeping a collection
    must retain its Private overrides; deleting it removes only its own overrides.
    For a long configuration conflict, the native prompt must show the actual
    differences, including a late override beyond 1,500 characters. Large sets of
    differences require reviewing every bounded page before choosing a complete
    version; Cancel or lock applies no decision.

## Capability regression checks (#1141)

Exercise selected folder export, Export all, and PhotoKit export with Photos
already authorized. A direct run carrying `operation.widen: ['location']`
without consent must fail before any facade/bridge call; main's refusal names
`location` (IPC transports retain their opaque failure envelope). A passive
`disclosure:preview`, a cancelled confirmation, or a renderer-supplied boolean
does not authorize a run. After affirmative native confirmation, send the
returned `disclosure.consent` with an empty wire widening list. Main recovers
the widening set from its stored capability and compiles the plan.

Reuse the token, including two concurrent calls: only the first may enter
export. Change photo IDs, boundary, destination class, narrowing, payload or
metadata mode: the call fails and burns the capability. Change a library,
collection or photo policy, lock and unlock, switch libraries and back, or wait
five minutes: the old token fails. Change Export all's selection after preview:
it fails rather than extending consent to the new photos. Changes during the
native prompt also prevent issuance. Refresh the preview and confirm again to
retry. Baked and other ordinary exports with no widening need no token.

## Collection and photo overrides (#1139)

1. With two ordinary albums and a photo belonging to both, set a field Private
   in one album and Public in the other using **Actions → Disclosure**. The
   photo's Inspector **Photo disclosure** section must show the narrowest
   inherited class (Private), the library class, and the resolved class.
   Smart Albums and folders have no membership-based disclosure editor.
2. Keep the library's title Shared. In an ordinary album's Disclosure sheet,
   choose Title Private. Export members with metadata: title is withheld.
   Inherit clears only that scope's override. Clearing a narrowing override
   requires confirmation when the inherited class would widen disclosure.
3. Give two sibling photos GPS metadata. In one photo's Inspector, choose
   Precise location Shared. Before **Confirm widening**, nothing is written;
   Cancel leaves policy unchanged. Confirm, then export: GPS crosses for this
   photo while its sibling remains Private. Activity records only the field
   name and classifications, never coordinates. The renderer does not mint an
   operation capability by changing a preference.
4. Select a different photo while a settings read/save is pending. The old
   result must not appear on the new photo. A failed read/save shows an error
   and Reload; it must not claim a setting was saved. Locking prevents the
   main-side operation; a locked photo shows no scope editor. Changing policy
   while a widening confirmation is pending dismisses that stale choice.
   Favorite toggles, metadata edits and other photos’ membership changes do
   not dismiss the choice; changes to this photo’s album membership do.

Automated coverage: `tests/e2e/disclosure-overrides.spec.ts` exercises the real
album sheet, Inspector and Export preview with a sibling; `tests/db/disclosure.test.ts`
checks main-computed inheritance and resolver agreement, clear/idempotent writes,
consent-revision updates, exported title withholding and GPS-bearing original
acceptance/refusal for widened and private siblings; `tests/dom/disclosure-overrides.test.tsx` checks
confirmation, cancellation, errors, stale reads and pending-policy changes.
`DisclosureOverrides.stories.tsx` and `Inspector.stories.tsx › PhotoDisclosure`
exercise both editor contexts and keyboard-accessible controls in Storybook.
