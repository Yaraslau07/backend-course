/** Gives back the slot taken by `ConversionSlots.take()`; calling it again does nothing. */
export type ReleaseSlot = () => void;

/**
 * Why no slot is free: `user_busy` when this user already runs their share (D104), `busy` when the
 * instance is full (D102). The user's own limit is reported first.
 */
export type SlotRefusal = 'busy' | 'user_busy';

/**
 * How many conversions one instance runs or queues at once (issue #24, D102): the pool's threads
 * plus its queue, and at most `perUser` of them for one user (D104), so no single user can take
 * every slot. Uploads don't hold a slot, so a slow upload can't block other users.
 */
export class ConversionSlots {
  constructor(
    readonly capacity: number,
    readonly perUser: number,
  ) {}

  /** Why `take(userId)` would be refused right now, or null if it would succeed. */
  check(userId: string): SlotRefusal | null {
    throw new Error(`not implemented: ${userId}`);
  }

  /** A slot for this user, or why there is none. */
  take(userId: string): ReleaseSlot | SlotRefusal {
    throw new Error(`not implemented: ${userId}`);
  }
}
