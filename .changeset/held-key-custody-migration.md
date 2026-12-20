---
'overlook': minor
---

Add an explicit, cancellable migration from imported library keys to this device’s write key. Originals, previews and retained sidecars keep their bytes and ownership; interrupted work recovers before the library reopens. Migration preserves backup exclusions and leaves key removal as a separate action. Offloaded originals must be restored first, and provider-backed migration requires immutable pCloud publication.
