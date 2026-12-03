/** Gives back the slot taken by `ConversionSlots.take()`; calling it again does nothing. */
export type ReleaseSlot = () => void;

/**
 * How many conversions one instance runs or queues at once (issue #24, D102): the pool's threads
 * plus its queue. Uploads don't hold a slot, so a slow upload can't block other users.
 */
export class ConversionSlots {
  constructor(readonly capacity: number) {}

  /** Whether every slot is taken right now. */
  get full(): boolean {
    throw new Error('not implemented');
  }

  /** A slot, or null when every slot is taken. */
  take(): ReleaseSlot | null {
    throw new Error('not implemented');
  }
}
