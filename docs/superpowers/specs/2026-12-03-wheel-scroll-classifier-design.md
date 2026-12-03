# Wheel scroll without inertia (VS Code classifier) — design

Date: 2026-12-03
Status: draft, waiting for owner approval

## Intent and why

Since log_viewer2-xe0 (JS-owned scroll state, `ui/src/scrollState.ts`) every wheel
event stream gets the same momentum glide tail (exponential decay, τ=550 ms) after
the events stop. On a MacBook trackpad that feels right; on a physical mouse wheel
it feels unnatural — a wheel tick expects discrete steps, not a glide.

How VS Code solves the same problem (`src/vs/base/browser/ui/scrollbar/scrollableElement.ts`):

- It adds **no inertia of its own by default**. Trackpad inertia comes from the OS,
  which keeps delivering decaying wheel events after the touch ends; Monaco applies
  each event immediately.
- For a physical mouse wheel it classifies the event stream
  (`MouseWheelClassifier`): 5-event ring buffer, weighted score over the last
  events — both axes moving → touchpad; non-integer deltas → touchpad;
  exact integer multiples of each other → physical wheel. Score ≤ 0.5 ⇒ wheel.
- Physical-wheel events get **instant, discrete** application
  (`mouseWheelSmoothScroll` is forced off for `ScrollableElement`); the optional
  self-made inertia loop (`inertialScroll`) is off by default and touchpad-only.

## Goal

- Physical mouse wheel: ticks apply 1:1, **no glide tail** — each gesture step
  stops when the events stop.
- Trackpad (continuous stream): behavior unchanged from today (EMA velocity +
  exponential glide), which the owner already validates as good on macOS.

## Non-goals / anti-goals

- No smooth-scroll animation toward a tick target (VS Code's
  `setScrollPositionSmooth` path stays out).
- No changes to thumb drag, keyboard, jumps/installs (`setTopPx` untouched).
- No new user-visible settings; the classifier is automatic.
- No reliance on OS momentum events (that was the discarded option B — it would
  require proving WKWebView delivers momentum-phase wheel events to JS).

## Approach

1. **New pure module `ui/src/wheelClassifier.ts`** — a faithful port of VS Code's
   `MouseWheelClassifier` scoring (reference: the vscode file above):
   5-event buffer, weighted score; both-axes → non-wheel, non-integer deltas →
   non-wheel, exact integer multiples → wheel; `isPhysicalMouseWheel()` ⇔
   score ≤ 0.5. Fully vitest-tested, zero DOM/React.
2. **`scrollState.ts` change, minimal:** `applyWheel` takes one extra input —
   the classification verdict. Wheel → velocity 0, `animating: false` (the px
   still integrate 1:1 and clamp at edges exactly as now). Continuous → current
   behavior unchanged. The glide math (`applyTick`, τ, EPS) is untouched.
3. **Wiring in `LogTable.tsx`:** each wheel event feeds the classifier, then the
   verdict routes into `applyWheel`. The classifier instance lives beside the
   state ref; nothing else moves.

Known trade-off of the classifier (accepted, same as VS Code): a two-finger
perfectly-axis-aligned trackpad drag with integer-looking deltas could be
misread as a wheel; the score weights make this practically rare, and the
failure mode is just "no glide tail".

## Left to the builder

- Exact score weights/order of rules — copy from the VS Code source, do not
  invent; tests pin the classifier on the cases from that source's rules.
- Signatures and test placement per repo conventions (pure modules + vitest
  under `ui/`, run from `ui/`).

## Approaches considered (decided)

- **A. Port the VS Code classifier; wheel = discrete, trackpad = current glide.**
  **Chosen.** Proven in the environment we modeled ourselves after.
- **B. Drop our glide entirely; rely on OS momentum events 1:1.** Rejected:
  needs unproven WKWebView momentum-delivery bet, changes trackpad feel.
- **C. Heuristic without classifier (integer multiples ⇒ no tail).** Rejected:
  strictly cruder variant of A at nearly the same cost.
