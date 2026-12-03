/*
 * Faithful TypeScript port of VS Code's MouseWheelClassifier
 * (vs/base/browser/mouseWheelClassifier.ts).
 *
 * Classifies a wheel-event stream into "physical mouse wheel" (discrete,
 * non-accelerating ticks) vs "touchpad / magic mouse" (continuous deltas).
 * A score towards 0 indicates a physical mouse wheel; towards 1, a touchpad.
 *
 * Differences from the original: no DOM, no zoom handling (the caller passes
 * plain deltas), timestamps dropped (the original stores but never uses them
 * in scoring), and the ring buffer indices are replaced by a newest-first
 * array capped at `CAPACITY` items.
 */

interface WheelClassifierItem {
  deltaX: number;
  deltaY: number;
  score: number;
}

const CAPACITY = 5;

export class WheelClassifier {
  /** Newer items come first; length <= CAPACITY (oldest dropped). */
  private readonly _items: WheelClassifierItem[] = [];

  /**
   * `Math.pow(2, -1) * newest + Math.pow(2, -2) * 2nd-newest + ...`;
   * the oldest retained item takes the remaining influence.
   */
  isPhysicalMouseWheel(): boolean {
    if (this._items.length === 0) {
      // no elements
      return false;
    }

    let remainingInfluence = 1;
    let score = 0;
    let iteration = 1;

    for (let index = 0; index < this._items.length; index++) {
      const item = this._items[index];
      const isOldest = index === this._items.length - 1;
      const influence = isOldest ? remainingInfluence : Math.pow(2, -iteration);
      remainingInfluence -= influence;
      score += item.score * influence;
      if (isOldest) {
        break;
      }
      iteration++;
    }

    return score <= 0.5;
  }

  /**
   * Record an event's deltas. `accept` must precede `isPhysicalMouseWheel()`
   * so the current event is counted in the verdict.
   */
  accept(deltaX: number, deltaY: number): void {
    const previousItem = this._items.length > 0 ? this._items[0] : null;
    const item: WheelClassifierItem = { deltaX, deltaY, score: 0 };
    this._items.unshift(item);
    if (this._items.length > CAPACITY) {
      // Drop oldest
      this._items.pop();
    }
    item.score = this._computeScore(item, previousItem);
  }

  /**
   * A score between 0 and 1 for `item`.
   *  - a score towards 0 indicates that the source appears to be a physical mouse wheel
   *  - a score towards 1 indicates that the source appears to be a touchpad or magic mouse, etc.
   */
  private _computeScore(item: WheelClassifierItem, previousItem: WheelClassifierItem | null): number {
    if (Math.abs(item.deltaX) > 0 && Math.abs(item.deltaY) > 0) {
      // both axes exercised => definitely not a physical mouse wheel
      return 1;
    }

    let score: number = 0.5;

    if (!this._isAlmostInt(item.deltaX) || !this._isAlmostInt(item.deltaY)) {
      // non-integer deltas => indicator that this is not a physical mouse wheel
      score += 0.25;
    }

    // Non-accelerating scroll => indicator that this is a physical mouse wheel
    // These can be identified by seeing whether they are the module of one another.
    if (previousItem) {
      const absDeltaX = Math.abs(item.deltaX);
      const absDeltaY = Math.abs(item.deltaY);

      const absPreviousDeltaX = Math.abs(previousItem.deltaX);
      const absPreviousDeltaY = Math.abs(previousItem.deltaY);

      // Min 1 to avoid division by zero, module 1 will still be 0.
      const minDeltaX = Math.max(Math.min(absDeltaX, absPreviousDeltaX), 1);
      const minDeltaY = Math.max(Math.min(absDeltaY, absPreviousDeltaY), 1);

      const maxDeltaX = Math.max(absDeltaX, absPreviousDeltaX);
      const maxDeltaY = Math.max(absDeltaY, absPreviousDeltaY);

      const isSameModulo = maxDeltaX % minDeltaX === 0 && maxDeltaY % minDeltaY === 0;
      if (isSameModulo) {
        score -= 0.5;
      }
    }

    return Math.min(Math.max(score, 0), 1);
  }

  private _isAlmostInt(value: number): boolean {
    const epsilon = Number.EPSILON * 100; // Use a small tolerance factor for floating-point errors
    const delta = Math.abs(Math.round(value) - value);
    return delta < 0.01 + epsilon;
  }
}
