# Scroll cap 2^25 px: research (fresh, 2026-12-02)

resolution: log_viewer2-xe0 — option 1 (JS-owned scroll state) landed;
see the bead for [Actions]/[Acceptance] and ui/src/scrollState.ts.

Draft note — conclusions went to the bead. Superseded bead
log_viewer2-8xq (compressed scroll + scroll-window pivot) was deleted by the
owner; do NOT treat its designs as constraints.

## Problem

Virtualized table spacer = rowCount × 18 px. At 19M rows it is ~343.6M px, but
WKWebView clamps the scrollable range to ~2^25 px (= 33,554,432 CSS px):
last reachable row ≈ (2^25−1)/18 = 1,864,134 — matches the owner screenshot
exactly. Search, level counters and the core model see the whole file
(open_bench: lines=19091723); only scroll navigation is cut.

## Engine limits (agent report, web-verified where linked)

| Engine  | Max scroll range          | Status                        |
|---------|---------------------------|-------------------------------|
| WebKit  | ≈ 2^25 px (33,554,432)    | consistent with our repro; `scrollDimensionLimit` hinted in WebCore sources, exact constant unverified |
| Blink   | 33,554,428 px (2^25−4)    | reported (SO), unverified fetch |
| Gecko   | 17,895,697 px (2^30/60 app units, bug 550295 cited) | arithmetic consistent, unverified |

- No documented CSS/DOM escape raises the cap: it is an engine clamp on a
  per-ScrollableArea offset, style-independent (per searched sources;
  nothing found to contradict).
- CSS `zoom` pre/post-cap interaction in WebKit: documented nowhere found;
  cheap spike experiment only.
- TanStack/virtual patches WebKit *interaction* quirks inside the cap
  (issues #640, #924 closed) — confirms WebKit wheel/CorrectionHandling is
  first-class hard even below the cap.
- react-virtuoso historically published a "WebKit hack" (batched scroll
  containers / offset reset); the doc has been removed from virtuoso.dev
  (404, absent from sitemap) — community churn on this problem is real.
- Monaco/VS Code: own scrollbar, scrollTop is a JS variable, DOM container
  is viewport-sized — structurally cap-immune (knowledge, unverified cite).

Constraints from our code: ROW_HEIGHT_PX=18 lives in viewportAnchoring.ts;
§8 scroll-to-row and the transition-frame anchor math route through it; any
solution must keep those semantics testable headless (rule 4).

## Options

- **0. Accept the cap.** Scrollbar covers the first ~1.86M rows; the rest is
  reachable via jump-to-line/search/keyboard only. Cheapest; but "wheel
  reaches file end" is a reasonable owner expectation for a log viewer.
- **1. JS-owned scroll state (Monaco pattern).** No giant spacer: viewport-
  sized container, rows painted from a JS offset, own full-file scrollbar
  thumb, wheel/touch deltas + own momentum physics. Provably cap-immune by
  construction. Cost: momentum/rubber-band emulation; scrollbar is ours.
- **2. Batched reset scroller (Virtuoso's historic WebKit trick).** One
  native scroller kept in-cap; on approaching an edge, re-centre it by a
  row-compensated shift. Native momentum preserved if WebKit tolerates
  programmatic scrollTop resets during a momentum animation — UNVERIFIED,
  the key spike question. Our failed scroll-window pivot was this family.
- **3. Scroll multiplier mapping (old SCALE design).** Spacer clamped; above
  the anchor, wheel deltas ×k. Already tried by the owner: broke native
  trackpad feel; scrollbar granularity collapses.
- **4. CSS `zoom` escape.** If WebKit's cap applies post-zoom, zooming the
  scroller by ~0.1 multiplies the reachable row range ~10x. Unverified; one
  afternoon spike, and sub-px row layout + hit-testing need counter-scaling.

## Recommendation (to validate in the spike)

Option 1 as the architecture (cap-immune, not a workaround), with option 2's
reset trick spiked as the momentum source: if a scrollTop reset mid-gesture
survives WebKit momentum, we get native feel + unbounded range; otherwise
option 1's own decay physics. Spike must also (a) measure the exact cap in
the real debug app, (b) test zoom pre/post-cap (option 4 lottery ticket).

## Open questions

- Does WKWebKit keep wheel momentum through a programmatic scrollTop reset?
- Does CSS zoom change the reachable range pre- or post-cap?
- Exact WebKit constant + version: spike in the app's own webview.
