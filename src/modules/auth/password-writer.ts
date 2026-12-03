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
 * Issue #25 (D96): the one write that replaces a password. Stub; the implementation follows the
 * tests.
 */
@Injectable()
export class PasswordWriter {
  constructor(private readonly challenges: ChallengeEngine) {}

  replace(
    manager: EntityManager,
    userId: string,
    passwordHash: string,
  ): Promise<number> {
    void [manager, userId, passwordHash, this.challenges];
    return Promise.reject(new Error('PasswordWriter.replace: not implemented'));
  }
}
