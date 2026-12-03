/** Gives back the slot taken by `ConversionSlots.take()`; calling it again does nothing. */
export type ReleaseSlot = () => void;

/**
 * How many conversions one instance runs or queues at once (issue #24, D102): the pool's threads
 * plus its queue. Uploads don't hold a slot, so a slow upload can't block other users.
 */
export class ConversionSlots {
  private taken = 0;

  constructor(readonly capacity: number) {}

  /** Whether every slot is taken right now. */
  get full(): boolean {
    return this.taken >= this.capacity;
  }

  /** A slot, or null when every slot is taken. */
  take(): ReleaseSlot | null {
    if (this.full) return null;
    this.taken += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.taken -= 1;
    };
  }
}
