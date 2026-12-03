import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import type { ChallengeScenario } from '@/core/mail/templates';
import { ChallengeEngine } from '@/modules/challenges/challenge-engine.service';

/** Challenges a password change ends: each was started with, or leads to, the old password. */
export const ENDED_BY_PASSWORD_CHANGE: readonly ChallengeScenario[] = [
  'login',
  'email_change',
  'deletion',
  'password_reset',
];

/**
 * Issue #25 (D96): the one write that replaces a password, for a change, a reset and an admin
 * reset. In the caller's transaction, after it has locked the user row (user → challenge):
 * - the new hash and a session-version bump in one statement, so every token signed before it is
 *   refused from the next request on (D83, D90);
 * - every outstanding challenge the old password started or could finish is consumed as `replaced`:
 *   a pending login was opened with the old password, and an email change or a deletion with
 *   its step-up.
 * Hash before the transaction (D40); this never runs argon2.
 */
@Injectable()
export class PasswordWriter {
  constructor(private readonly challenges: ChallengeEngine) {}

  /** The new session version, for the caller that re-signs its own session. */
  async replace(
    manager: EntityManager,
    userId: string,
    passwordHash: string,
  ): Promise<number> {
    const [rows] = await manager.query<[{ session_version: number }[], number]>(
      `UPDATE users
          SET password_hash = $2, session_version = session_version + 1, updated_at = clock_timestamp()
        WHERE id = $1
    RETURNING session_version`,
      [userId, passwordHash],
    );
    // The caller holds the row's lock, so a missing row is a bug, not a race.
    if (!rows.length)
      throw new Error('PasswordWriter: the locked user is gone');
    for (const scenario of ENDED_BY_PASSWORD_CHANGE)
      await this.challenges.consumeOutstanding(
        manager,
        scenario,
        userId,
        'replaced',
      );
    return rows[0].session_version;
  }
}
