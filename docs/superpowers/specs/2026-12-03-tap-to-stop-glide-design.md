# Tap-to-stop during glide (owner, 2026-12-03) — short design

Date: 2026-12-03
Status: approved by owner

## Intent and why

During the trackpad momentum glide the owner cannot click any row: the rows
slide every rAF frame (~18 px/frame), so between mousedown and mouseup the
target slides away, the click's common ancestor becomes the container and the
row's `onClick` never fires. Requested behavior: a click during the glide
stops everything and selects the row under the pointer.

## Goal

Any mousedown inside the scroller stops the glide immediately; the click then
resolves on the frozen position and selects the row the user pointed at.

## How

- Extend the existing scroller `onMouseDown` handler (`LogTable.tsx`, the one
  already closing the context menu) with `stopMomentum()`. One line + comment.
- Glide restarts on the next wheel/touchpad event as today (existing behavior).
- Scrollbar drag and keyboard jumps already kill the glide (untouched).

## Non-goals / anti-goals

- No hover-based stopping, no change to momentum math (`scrollState.ts`
  untouched), no new headless actions.

## Approaches considered (decided)

- **A. Stop on mousedown anywhere in the scroller (chosen):** the fix at the
  event that breaks the click; the freeze guarantees mousedown/mouseup hit the
  same element, so selection lands on the pointed row.
- **B. Stop only on row mousedown:** leaves header/blank clicks gliding, no
  benefit over A.
- **C. Make clicks work without stopping (pointer events bookkeeping per
  frame):** fighting the browser's same-target click rule every frame —
  complex for a worse result (the list keeps moving under the pointer).

## Verification

- LogTable glue test (same harness as log_viewer2-40e): fractional-delta
  events start the glide, captured rAF ticks keep advancing, then a dispatched
  `mousedown` freezes the position — later manual ticks cannot move it, and
  the click selects the pointed row (asserted through the handle selection
  text RPC).
- Full gates from `ui/`: `npx vitest run`, `npm run build`.
