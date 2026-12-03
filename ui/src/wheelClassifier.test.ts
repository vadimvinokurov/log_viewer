import { describe, expect, it } from "vitest";
import { WheelClassifier } from "./wheelClassifier";

// Faithful port of VS Code's MouseWheelClassifier (vs/base/browser/mouseWheelClassifier.ts):
// a score towards 0 = physical mouse wheel, towards 1 = touchpad / magic mouse.
// Expected booleans are derived from the ported rules (plan 2026-12-03, Task 1).

describe("WheelClassifier", () => {
  it("lone integer-axis event is a wheel", () => {
    // score .5 (base); single event takes influence 1 => total .5 <= .5
    const c = new WheelClassifier();
    c.accept(0, 120);
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });

  it("fractional deltas read as trackpad", () => {
    // 12.34 is not almost-integer => score .75; single event influence 1 => .75 > .5
    const c = new WheelClassifier();
    c.accept(0, 12.34);
    expect(c.isPhysicalMouseWheel()).toBe(false);
  });

  it("both axes exercised -> trackpad", () => {
    // score 1 (both axes nonzero); single event influence 1 => 1 > .5
    const c = new WheelClassifier();
    c.accept(10, 120);
    expect(c.isPhysicalMouseWheel()).toBe(false);
  });

  it("non-accelerating integer multiples confirm the wheel", () => {
    // ev2: 120 % 60 == 0 on the only exercised axis => score .5 - .5 = 0
    // total = .5 * 1/2 + 0 * 1/2 = .25 <= .5
    const c = new WheelClassifier();
    c.accept(0, 120);
    c.accept(0, 60);
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });

  it("a trackpad blip decays out fast", () => {
    const c = new WheelClassifier();
    c.accept(0, 12.34);
    expect(c.isPhysicalMouseWheel()).toBe(false);
    // ev2: 120 % 12.34 !== 0 on the delta axis => score .5 stays
    // total = .75 * 1/2 + .5 * 1/2 = .625 > .5
    c.accept(0, 120);
    expect(c.isPhysicalMouseWheel()).toBe(false);
    // ev3: 120 % 120 == 0 => score .5 - .5 = 0
    // total = .75 * 1/4 + .5 * 1/4 + 0 * 1/2 = .3125 <= .5
    c.accept(0, 120);
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });

  it("sustained fractional stream never reads as wheel", () => {
    // every event scores .75 (fractional, and varied deltas are never exact
    // multiples of one another); total stays at 1/2-weighted .75 > .5.
    // (Varied deltas, NOT a constant one: x % x === 0 always, so a constant
    // fractional stream cancels its own penalty — see the next test.)
    const c = new WheelClassifier();
    for (let i = 0; i < 5; i++) {
      c.accept(0, 13.1 + i * 0.1);
      expect(c.isPhysicalMouseWheel()).toBe(false);
    }
  });

  it("a constant fractional stream cancels itself (VS Code quirk), reads as wheel from event 2", () => {
    // ev2: 13.1 % 13.1 === 0 (x % x is always 0) => score .75 - .5 = .25;
    // total = .25 * 1/2 + .75 * 1/2 = .5 <= .5 => true — identical in VS Code.
    const c = new WheelClassifier();
    c.accept(0, 13.1);
    expect(c.isPhysicalMouseWheel()).toBe(false);
    c.accept(0, 13.1);
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });

  it("empty history is not a wheel", () => {
    // VS Code: no elements => false
    const c = new WheelClassifier();
    expect(c.isPhysicalMouseWheel()).toBe(false);
  });

  it("history is capped at 5 events (oldest drops out)", () => {
    // 1 trackpad blip then 5 perfect wheel events: the blip has left
    // the ring after the 5th => every retained event scores 0 or .5-ish
    // total = .5/8 + 0 + 0 + 0 + 0 = .0625 <= .5
    const c = new WheelClassifier();
    c.accept(0, 12.34);
    for (let i = 0; i < 5; i++) {
      c.accept(0, 120);
    }
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });

  it("exact integer multiples on previous event cancel the base score", () => {
    // ev2: |120| vs |120| => 120 % 120 == 0 => score .5 - .5 = 0 (clamped at 0)
    // total = .5 * 1/2 + 0 * 1/2 = .25
    const c = new WheelClassifier();
    c.accept(0, 120);
    c.accept(0, 120);
    expect(c.isPhysicalMouseWheel()).toBe(true);
  });
});
