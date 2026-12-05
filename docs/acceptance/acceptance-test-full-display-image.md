# Acceptance Test: Full-Display Image

Issues: [#501](https://github.com/qwts/photos/issues/501),
[#513](https://github.com/qwts/photos/issues/513),
[#499](https://github.com/qwts/photos/issues/499),
[#449](https://github.com/qwts/photos/issues/449), and
[overlook#898](https://github.com/qwts/overlook/issues/898)

## Purpose

Verify that full view keeps the photo visually dominant, preserves a useful
zoom and focal position while navigating, and resets state at the correct
session boundaries. This script complements automated geometry, Storybook, and
Electron coverage, including the keyboard-pan contract from #449.

## Setup

1. Open a library containing adjacent landscape, portrait, square, and
   near-square photos, plus one unavailable or corrupt item.
2. Open the first photo in full view at the normal window size.
3. Repeat the matrix at the minimum supported window size and with Inspector
   both closed and docked.

## Image-first chrome

1. Click the displayed image once.
2. Confirm the top bar, navigation, transform controls, metadata strip, and
   Inspector chrome hide, leaving no distraction over the image.
3. Move the pointer or focus a control by keyboard. Confirm the chrome returns.
4. Double-click the image. Confirm Fill activates without the single-click
   gesture hiding the controls before the double-click completes.

## Control bar position and movement

1. Open Lightbox with the Inspector closed. Confirm the combined edit, orientation,
   and zoom bar is horizontally centered with its bottom edge 100 px above the
   bottom of the viewer.
2. Drag the grip toward the middle of the photo, then release. Confirm the
   groups move together and the bar stays where released.
3. Drag near the top, then the bottom. Confirm the bar snaps to the horizontal
   center and lands 100 px from the respective viewer edge.
4. Click the grip, then click a spot over the photo to place the bar there.
   Repeat near either edge. Press Escape with placement active to cancel it.
5. Focus the grip. Use the arrow keys to move the bar and Home and End to dock
   it at the top and bottom. Confirm the photo stays selected while moving it.
6. Switch photos, open the Inspector, and try the minimum window size and
   200% zoom. Confirm the bar retains its position, recenters in the available
   viewer when docked, and stays between the title and metadata strips. Scroll
   the groups if the compact window needs more room for the controls.
7. Test the edit, orientation, and zoom controls. Confirm they keep their
   independent focus states and fade and wake with the rest of the chrome.

## Transform persistence

1. Zoom above Fit and pan to a recognizable edge or subject.
2. Navigate Previous and Next across landscape and portrait photos.
3. Confirm the zoom scale persists and the same normalized focal region remains
   useful. The image must reclamp without blank space, NaN transforms, or a
   stale frame.
4. Double-click a portrait photo to activate Fill, then navigate with the arrow
   keys. Confirm every next photo inherits **Fill behavior**, not the prior
   photo's numeric zoom percentage. Fill is `cover`, never `contain`: whatever
   the photo and whatever the window, the image reaches all four edges, so
   **there are never bars on any side** — it overflows on the axis where the
   photo is proportionally longer than the window, and that axis scrolls.
5. Pan to an edge and navigate again. Confirm Fill recomputes for each aspect
   ratio while retaining a useful normalized focal direction. Only a photo whose
   aspect ratio exactly matches the window scrolls on neither axis; nothing ever
   requires both.
6. Open the square photo in a wide display area, then in a tall one. Confirm it
   matches the longer window axis each time — width edge to edge with top and
   bottom overflowing when the window is wide, height edge to edge with the
   sides overflowing when it is tall — and confirm only the overflowing axis
   scrolls. A square has no long side to fit by accident, so bars here mean Fill
   has regressed to `contain` (#968).
7. Dock and undock Inspector, then resize the window. Confirm the transform
   reclamps and every image continues to cover the required viewport axes.
8. Rotate or flip one photo, then navigate. Confirm orientation resets for the
   next photo while zoom/fill/pan persist.

## Reset and failure boundaries

1. Use **Fit image (0)**. Confirm zoom and pan reset immediately.
2. Zoom again, close full view to the gallery, and reopen any photo. Confirm a
   fresh Fit view with centered pan.
3. Switch libraries or lock and unlock the app, then reopen full view. Confirm
   no transform leaks from the prior session.
4. Navigate from a zoomed photo to an unavailable or corrupt item. Confirm the
   explicit unavailable state appears without blank-space artifacts and the
   transform resets safely before a compatible image is shown again.

## Accessibility and motion

1. At 200% application zoom, confirm every full-view control remains reachable
   and the image does not obscure focused controls.
2. Zoom until the image overflows both axes. Confirm all four Arrow keys pan in
   their expected directions and stop at the image bounds without exposing blank
   space.
3. Reset to Fit. Confirm Left/Right return to Previous/Next photo navigation.
   In Fill mode with one-axis overflow, confirm arrows pan on the overflowing
   axis while Left/Right still navigate when horizontal panning is unavailable.
4. With reduced motion enabled, repeat navigation and reset. Confirm no
   nonessential transform or chrome animation plays.
5. Confirm all visible controls have keyboard focus states and accessible names.

## Automated evidence

- `tests/lightbox/lightbox-geometry.test.ts`
- `src/renderer/src/lightbox/Lightbox.stories.tsx`
- `tests/e2e/lightbox.spec.ts`
- `design/handoff/references/06-lightbox-default-contain.png`
- Acceptance ledger entries `m06-lightbox-transform` and
  `m06-lightbox-fill-cover`

## Required gates

- `npm run ci`
- `npm run test:stories:ci`
- `npm run test:e2e`
