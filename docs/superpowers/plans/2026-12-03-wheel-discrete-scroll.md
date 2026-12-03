# Wheel = discrete steps (VS Code classifier port) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A physical mouse wheel scrolls in discrete 1:1 steps with no glide tail; the trackpad glide (EMA velocity + exponential decay) is unchanged.

**Architecture:** A pure port of VS Code's `MouseWheelClassifier` classifies each wheel event stream (wheel vs touchpad). `scrollState.applyWheel` takes the verdict; the wheel verdict applies the tick and stays put, the continuous verdict keeps today's glide. `LogTable` feeds raw deltas to the classifier and routes the verdict into `applyWheel`.

**Tech Stack:** TypeScript/vitest, React (wiring only).

**Spec:** `docs/superpowers/specs/2026-12-03-wheel-scroll-classifier-design.md`

## Global Constraints

- Pure modules: `wheelClassifier.ts` and `scrollState.ts` contain zero DOM/React (repo rule 4). Tests run from `ui/`.
- The classifier is a **faithful port** of VS Code `scrollableElement.ts` (downloaded copy at `/tmp/vscode-scrollableElement.ts`, lines 60–207): rules, weights, threshold `score <= 0.5`, epsilon `0.01 + Number.EPSILON * 100`. No invented factors.
- Deltas integrated 1:1, no multipliers (unchanged); edges clamp with no rubber band (unchanged).
- Public IPC shapes unchanged: the headless `wheel(deltaY, ts?)` signature stays.
- Commits plain per task (repo rule 8); per repo common-rules NO `Co-Authored-By` lines.
- All files English, except `docs/FUNCTIONAL_SPEC.html` (stays Russian, repo rule 6).

## Review Focus

1. **Horizontal-dominant wheel** (tilt / horizontal trackpad swipe): must keep the native horizontal path untouched (LogTable.tsx:899-905) — never classified, never prevented → pinned by the existing 2M-row test file's scroll behaviors; add one dispatch asserting a horizontal-dominant event leaves `viewport().scrollTop` unchanged.
2. **deltaY=0 events**: skipped before `wheelAction` (existing rule, line 906) — the classifier sees only scrolling events; stale buffer samples decay only through later events — same as VS Code, accepted, no test (unobservable).
3. **Diagonal trackpad event (deltaX≠0, vertical-dominant)**: must classify as touchpad (both axes → score 1) → glide; pinned by a classifier test (both-axes) and a glue assertion via the same discrete-vs-glide pair.
4. **First event after app start** (empty classifier buffer): integer delta → wheel verdict, a pure step, no crash → pinned by the classifier "lone integer event" test and the discrete glue test.
5. **Edges**: wheel verdict clamps at 0/max exactly like the old behavior; no rubber band → pinned by the wheel-branch tests in scrollState.

---

### Task 1: `WheelClassifier` — the faithful VS Code port

**Files:**
- Create: `ui/src/wheelClassifier.ts`
- Test: `ui/src/wheelClassifier.test.ts`

**Interfaces:**
- Consumes: nothing (pure).
- Produces: `export class WheelClassifier`; `accept(deltaX: number, deltaY: number): void` (order: then `isPhysicalMouseWheel(): boolean`). Ring capacity 5. Per-event score exactly per VS Code `_computeScore`: both axes nonzero → 1; else base 0.5, +0.25 if either delta non-integer (`_isAlmostInt` epsilon `0.01 + Number.EPSILON*100`), −0.5 if the event and the previous one are exact integer multiples of each other on both axes (`min = max(max(|dx|,|prevDx|), 1)` divisor per axis — VS Code's `Math.max(min(...), 1)` trick, line 187-193); clamp [0,1]. `isPhysicalMouseWheel()` = weighted sum ≤ 0.5: newest gets `2^-1`, next `2^-2`, …, the OLDEST retained event takes the remaining influence (`1 − Σ`), empty buffer → `false` (one event takes influence 1). Timestamps dropped: VS Code stores them but never uses them in scoring.

- [ ] **Step 1: Write the failing tests** (`ui/src/wheelClassifier.test.ts`) — exact expected booleans derived from the ported rules:

```ts
it("lone integer-axis event is a wheel", ...)      // accept(0, 120)  -> true  (score .5, single = influence 1)
it("fractional deltas read as trackpad", ...)      // accept(0, 12.34) -> false (score .75)
it("both axes exercised -> trackpad", ...)         // accept(10, 120)  -> false (score 1)
it("non-accelerating integer multiples confirm the wheel", ...)
   // accept(0,120); accept(0,60) -> true (ev2 score 0, total .25)
it("a trackpad blip decays out fast", ...)
   // accept(0,12.34) -> false
   // accept(0,120)  [120%12.34≠0 → score .5; total .625] -> false
   // accept(0,120)  [120%120==0 → score 0] -> true
it("sustained fractional stream never reads as wheel", ...)
   // accept(0, 13.1) ×5 in a loop, assert false after each
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run wheelClassifier` (from `ui/`).
Expected: FAIL — module not found.

- [ ] **Step 3: Implement** the class body per the Interfaces block, as a direct transcription of VS Code's `_computeScore`/`_isAlmostInt`/weighting (a simple newest-first array of ≤5 `{deltaX, deltaY, score}` items replaces the ring indices; the weighting loop is the one algorithmic piece — port it, don't re-derive).

- [ ] **Step 4: Run tests to verify pass**

Run: `npx vitest run wheelClassifier` (from `ui/`). Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/wheelClassifier.ts ui/src/wheelClassifier.test.ts
git commit -m "feat(ui): port VS Code's MouseWheelClassifier (wheel vs touchpad)"
```

### Task 2: `applyWheel` takes the verdict

**Files:**
- Modify: `ui/src/scrollState.ts:94-115` (`applyWheel`) and the module header comment (lines 17–22: the header's "the wheel keeps WebKit's native feel" paragraph gains one sentence — the verdict distinguishes wheel vs continuous; wheel = discrete).
- Test: `ui/src/scrollState.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces: `applyWheel(s: ScrollState, deltaY: number, deltaMode: number, tsMs: number, g: ScrollViewport, physicalWheel: boolean): ScrollState` — 6th required param. `physicalWheel === true` → returns `{ topPx: clampTop(s.topPx + px, g), velocity: 0, animating: false, lastTs: tsMs }` (tick 1:1, glide dead). `false` → the existing body byte-for-byte. `applyTick`, `setTopPx`, all exports untouched.

- [ ] **Step 1: Write the failing tests** (in `scrollState.test.ts`): the existing `describe("wheel")` and the momentum-tick chain calls pass `false` (ports, no behavior change asserted); new block:

```ts
describe("wheel verdict = physical wheel", () => {
  it("integrates discrete steps with no glide", ...) // (120,0,0,G,true) ×2: topPx 240, velocity 0, animating false, lastTs 50
  it("a wheel event kills an ongoing glide", ...)    // seed {topPx:100, velocity:3, animating:true}; applyWheel(...,120,true): topPx 220, velocity 0, animating false
});
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run scrollState` (from `ui/`): FAIL (signature mismatch).

- [ ] **Step 3: Implement** the guard + signature; update the header comment sentence.

- [ ] **Step 4: Run tests to verify pass** — `npx vitest run scrollState`: PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/scrollState.ts ui/src/scrollState.test.ts
git commit -m "feat(ui): applyWheel takes the wheel-vs-continuous verdict"
```

### Task 3: LogTable wiring + glue tests

**Files:**
- Modify: `ui/src/LogTable.tsx` — near the scroll refs (line ~179): `const classifierRef = useRef(new WheelClassifier());`. `wheelAction` (lines 247–260) becomes `(deltaY: number, deltaMode: number, tsMs: number, deltaX = 0)`: FIRST `classifierRef.current.accept(deltaX, deltaY)` and pass `classifierRef.current.isPhysicalMouseWheel()` as `applyWheel`'s 6th arg (accept must precede the verdict — the current event counts). Native listener line 913 passes `e.deltaX`. Headless action line 617 stays `wheel: (deltaY, ts?) => wheelAction(deltaY, 0, ts ?? 0)` — deltaX defaults to 0, the physical-wheel shape.
- Test: `ui/src/LogTable.test.tsx`

**Interfaces:**
- Consumes: `WheelClassifier` from Task 1, `applyWheel` 6th param from Task 2.
- Produces: no new exports; the `TableHandle` public surface unchanged.

- [ ] **Step 1: Write the failing glue tests** (deterministic, numbers not screenshots — stub `window.requestAnimationFrame` with `vi.spyOn(...).mockImplementation` returning incrementing ids so jsdom's native rAF never fires mid-test):

```ts
it("integer-delta native wheel: discrete steps, the glide loop never starts", ...)
  // dispatch WheelEvent deltaY:120 twice -> viewport().scrollTop === 240;
  // assert NO requestAnimationFrame call happened after the dispatches
it("fractional-delta native wheel: the glide loop starts and moves beyond the deltas", ...)
  // dispatch WheelEvent deltaY:12.34 three times (~40.02 integrated);
  // claim the captured rAF callbacks, invoke the latest with (lastTs + 100);
  // expect viewport().scrollTop > 40.02 (strictly greater — glide moved)
it("horizontal-dominant event keeps the native horizontal path (never classified)", ...)
  // dispatch WheelEvent deltaX:120, deltaY:10 on a harness where the table
  // has horizontal overflow -> viewport().scrollTop stays 0 (the native
  // scrollLeft path owns it; classifierRef must not consume it)
```

- [ ] **Step 2: Run to verify failure** — `npx vitest run LogTable` (from `ui/`): FAIL (glide would start today on every path / deltaX not passed).

- [ ] **Step 3: Implement** the wiring per the Interfaces block.

- [ ] **Step 4: Run tests to verify pass** — `npx vitest run LogTable` + `npx vitest run headless` (the headless `wheel` integration test must stay green unchanged): PASS.

- [ ] **Step 5: Commit**

```bash
git add ui/src/LogTable.tsx ui/src/LogTable.test.tsx
git commit -m "feat(ui): physical wheel scrolls discretely — classifier routes the verdict"
```

### Task 4: Spec §4 note + full gates

**Files:**
- Modify: `docs/FUNCTIONAL_SPEC.html` §4 (scrolling section) — one short Russian paragraph: physical wheel = discrete steps without inertia (the event stream is classified as in VS Code), continuous input (trackpad) keeps the momentum glide; no log-file details (repo rule 1 holds).

- [ ] **Step 1: Add the §4 paragraph.**
- [ ] **Step 2: Full gates from `ui/`**: `npx vitest run` (all suites green) and `npm run build` (tsc catches TS). Expected: both green.
- [ ] **Step 3: Commit**

```bash
git add docs/FUNCTIONAL_SPEC.html
git commit -m "docs(spec): §4 — wheel scrolls in discrete steps, momentum is continuous-input-only"
```
