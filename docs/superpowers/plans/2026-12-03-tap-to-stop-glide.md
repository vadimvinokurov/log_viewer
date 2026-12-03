# Tap-to-stop during glide Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A mousedown inside the scroller freezes the momentum glide; the click then selects the pointed row.

**Architecture:** The scroller's existing `onMouseDown` (menu close) gains `stopMomentum()`. No state/math changes — the rAF loop just never advances past the press.

**Tech Stack:** TypeScript/React (wiring), vitest.

**Spec:** `docs/superpowers/specs/2026-12-03-tap-to-stop-glide-design.md`

## Global Constraints

- Pure modules untouched (`scrollState.ts`, `wheelClassifier.ts`) — this is wiring + one glue test.
- Gates from `ui/`: `npx vitest run`, `npm run build`.
- Commits plain, NO `Co-Authored-By` lines (repo common-rules).

## Review Focus

1. **Press during glide mid-frame:** the freeze must hold against ANY later
   manual tick (the captured callbacks exist) — pinned by the glue test.
2. **Glide restarts on the next wheel event:** a post-stop wheel re-seeds the
   glide — pinned by a glue assertion (one more fractional event → rAF requested
   again).

---

### Task 1: wire stopMomentum into the scroller mousedown + glue test

**Files:**
- Modify: `ui/src/LogTable.tsx:1011` — the scroller div's `onMouseDown={() => setMenuPos(null)}` becomes a block: menu close + `stopMomentum()` with a two-line comment (the click-ancestor mechanism from the spec).
- Test: `ui/src/LogTable.test.tsx` — in the "JS-owned scroll behaviors" describe, next to the log_viewer2-40e glue tests.

**Interfaces:**
- Consumes: `stopMomentum` (in-component, already exists), the rAF-stub glide seeding pattern from the log_viewer2-40e tests.
- Produces: no new exports, `TableHandle` surface unchanged.

- [ ] **Step 1: Write the failing glue test**

```ts
it("a mousedown inside the scroller freezes the glide and the click selects the pointed row", ...)
  // 1) seed the glide: fractional wheel deltas (12.34 / 12.4, real dt gaps),
  //    rAF stub captures the momentum callbacks (same pattern as the 40e tests)
  // 2) dispatch MouseEvent mousedown ({bubbles:true}) on a specific row div
  //    (querySelector rows by painted index from the harness)
  // 3) dispatch click ("click", {bubbles:true}) on the SAME row → the handler's
  //    selection lands: assert via the handle text RPC (headless selection
  //    snapshot / selection accessor the 40e harness already asserts with)
  // 4) drive the captured momentum ticks with large dt → scrollTop unchanged
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run LogTable` (from `ui/`): FAIL (glide keeps moving through the mousedown — the freeze assertion).

- [ ] **Step 3: Implement** the wiring per the Interfaces block.

- [ ] **Step 4: Run tests to verify pass** — `npx vitest run LogTable`: PASS.
- [ ] **Step 5: Full gates** — `npx vitest run` and `npm run build` (from `ui/`): green.
- [ ] **Step 6: Commit**

```bash
git add ui/src/LogTable.tsx ui/src/LogTable.test.tsx
git commit -m "feat(ui): a press during the glide freezes it — the click selects the pointed row"
```
