import { randomBytes } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';
import { MailService, MailUnavailableError } from '@/core/mail/mail.service';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';
import {
  ChallengeEngine,
  ChallengeRejected,
  type IssuedChallenge,
  type Outcome,
} from '@/modules/challenges/challenge-engine.service';
import {
  CHALLENGE_RESEND_SECONDS,
  CHALLENGE_TTL_SECONDS,
} from '@/modules/challenges/challenge-scenarios';
import type { ChallengeMethod } from '@/modules/challenges/challenges.types';
import { validateUserId } from '@/modules/users/user-list-query';
import { uuidOrNull } from '@/modules/users/user-ids';

import { PasswordHasher } from './password-hasher';
import { PasswordWriter } from './password-writer';

/** How a reset names its challenge: the account's email and the code, or the magic-link token. */
export type ResetRef = { email: string; code: string } | { token: string };

const SCENARIO = 'password_reset';
const BUDGET = 'password_reset_emails';

interface UserRow {
  id: string;
  email: string;
  status: string;
}

/**
 * Issue #25. Forgot password (D97) and the admin reset (D98); the signed-in change is in the users
 * module, and all three write through `PasswordWriter` (D96).
 *
 * Forgot never tells whether an account exists. Its answer is the same fixed `202` for every
 * email and carries no challenge id: a code is entered with the account's email, a link carries
 * its own id. The answer is sent before any lookup: the challenge is issued and mailed afterwards,
 * so a real account does no more work before answering than an unknown one, and a cooldown or an
 * exhausted mail budget simply sends nothing. Every reset refusal is the same `400
 * invalid_challenge`. Lock order: user → challenge.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger('PasswordReset');

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly hasher: PasswordHasher,
    private readonly challenges: ChallengeEngine,
    private readonly limiter: RateLimiter,
    private readonly mail: MailService,
    private readonly writer: PasswordWriter,
  ) {}

  /** The same `202` body for every email; the work happens after the answer. */
  forgot(email: string): Record<string, unknown> {
    // Deferred, not just un-awaited: not even the first query runs before the answer is built.
    setImmediate(() => void this.issueAndSend(email));
    return {
      confirmationRequired: true,
      method: this.method(),
      expiresInSeconds: CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: CHALLENGE_RESEND_SECONDS,
    };
  }

  /**
   * `204`, or `400 invalid_challenge` for every refusal. The new password is hashed first, before
   * the challenge is even looked up, so an unknown one costs as much time as a real one; and
   * outside any transaction (D40). The reset doesn't sign in: the user logs in with the new
   * password (D97).
   */
  async reset(ref: ResetRef, newPassword: string): Promise<void> {
    const hash = await this.hasher.hash(newPassword);
    let tokenOwner: string | null = null;
    if ('token' in ref) {
      tokenOwner = await this.challenges.findUserId(
        this.db.manager,
        SCENARIO,
        ref,
      );
      if (!tokenOwner) this.refuseReset('not_found');
    }

    const outcome = await this.db.transaction(
      async (manager): Promise<Outcome<{ userId: string; email: string }>> => {
        const user =
          'token' in ref
            ? await this.lockUser(manager, 'id', tokenOwner)
            : await this.lockUser(manager, 'email', ref.email);
        if (!user) return this.notFound();
        let challengeId: string | undefined;
        if ('email' in ref) {
          // A code names the user's one outstanding reset challenge (one per user, D13).
          const latest = await this.challenges.latest(
            manager,
            SCENARIO,
            user.id,
          );
          if (!latest?.outstanding) return this.notFound();
          challengeId = latest.id;
        }
        const checked = await this.challenges.confirm(manager, SCENARIO, {
          ...('token' in ref
            ? { token: ref.token }
            : { challengeId: challengeId!, code: ref.code }),
          userId: user.id,
          userEligible: user.status === 'active',
        });
        // Returned, not thrown: a wrong code's counted attempt must commit (D38).
        if (!checked.ok) return checked;
        if (
          !(await this.challenges.claim(
            manager,
            SCENARIO,
            checked.value.id,
            'confirmed',
          ))
        )
          return {
            ok: false,
            error: new ChallengeRejected('invalid_challenge', 'claim_lost'),
          };
        await this.writer.replace(manager, user.id, hash);
        return { ok: true, value: { userId: user.id, email: user.email } };
      },
    );
    if (!outcome.ok) this.refuseReset(outcome.error.reason, tokenOwner);

    this.logger.log(
      {
        event: 'password_reset',
        result: 'success',
        userId: outcome.value.userId,
        sessionsRevoked: true,
      },
      'password reset',
    );
    void this.notify(outcome.value.email);
  }

  /**
   * D98: the guard has checked `users:update_any`. The password is replaced by the hash of a
   * random secret nobody keeps, so the old one stops working (someone who stole it can't just log
   * in again); every session ends; the user gets a reset challenge by mail and finishes it with
   * their email and the code, or the link. The admin never sees or picks a password and gets no
   * challenge id. The reset is committed before the mail, so a lost mail is reported
   * (`emailSent: false`), not a failure: the user can still use forgot.
   */
  async adminReset(
    actor: string,
    target: string,
  ): Promise<{ emailSent: boolean }> {
    validateUserId(target);
    const unusable = await this.hasher.hash(
      randomBytes(32).toString('base64url'),
    );
    const { user, issued } = await this.db.transaction(async (manager) => {
      const row = await this.lockUser(manager, 'id', uuidOrNull(target));
      if (!row) throw new AppException('not_found');
      if (row.status !== 'active') throw new AppException('conflict');
      await this.writer.replace(manager, row.id, unusable);
      // The writer consumed any earlier reset challenge, so a new one can always be issued.
      const created = await this.challenges.issue(manager, SCENARIO, {
        userId: row.id,
        method: this.method(),
      });
      if (!created.ok) throw created.error;
      return { user: row, issued: created.value };
    });

    let emailSent = true;
    try {
      await this.challenges.deliver(user.email, issued);
    } catch (error) {
      emailSent = false;
      this.mailLost(error);
    }
    this.logger.log(
      {
        event: 'password_admin_reset',
        result: 'success',
        actorUserId: actor,
        // The stored id, not the path text: the same form every other event logs (D51).
        targetUserId: user.id,
        sessionsRevoked: true,
        emailSent,
      },
      'password reset by an admin',
    );
    return { emailSent };
  }

  /* ---------- internals ---------- */

  /**
   * After the answer: an active account gets a challenge and its mail, unless one went out in the
   * last 60 s (that one is still valid) or the user's 5 mails an hour are used up. Never rejects:
   * a failure is logged by category, never with the address.
   */
  private async issueAndSend(email: string): Promise<void> {
    try {
      const attempt = await this.db.transaction(
        async (
          manager,
        ): Promise<{ issued: IssuedChallenge; to: string } | string> => {
          const user = await this.lockUser(manager, 'email', email);
          if (!user) return 'not_found';
          if (user.status !== 'active') return 'user_inactive';
          const latest = await this.challenges.latest(
            manager,
            SCENARIO,
            user.id,
          );
          if (latest?.outstanding && latest.age < CHALLENGE_RESEND_SECONDS)
            return 'cooldown';
          const slot = await this.limiter.consume(BUDGET, [user.id], manager);
          if (!slot.allowed) return 'email_budget';
          const issued = await this.challenges.issue(manager, SCENARIO, {
            userId: user.id,
            method: this.method(),
          });
          return issued.ok
            ? { issued: issued.value, to: user.email }
            : issued.error.reason;
        },
      );
      if (typeof attempt === 'string') {
        this.event('not_sent', attempt);
        return;
      }
      await this.challenges.deliver(attempt.to, attempt.issued);
      this.event('sent');
    } catch (error) {
      this.mailLost(error);
    }
  }

  private event(result: 'sent' | 'not_sent', reason?: string): void {
    this.logger.log(
      { event: 'password_forgot', result, ...(reason ? { reason } : {}) },
      'password reset requested',
    );
  }

  private method(): ChallengeMethod {
    return this.config.get('PASSWORD_RESET_METHOD');
  }

  private async lockUser(
    manager: EntityManager,
    by: 'id' | 'email',
    value: string | null,
  ): Promise<UserRow | undefined> {
    const [user] = await manager.query<UserRow[]>(
      by === 'id'
        ? `SELECT id, email, status FROM users WHERE id = $1 FOR UPDATE`
        : `SELECT id, email, status FROM users WHERE email = $1 FOR UPDATE`,
      [value],
    );
    return user;
  }

  private notFound(): Outcome<never> {
    return {
      ok: false,
      error: new ChallengeRejected('invalid_challenge', 'not_found'),
    };
  }

  private mailLost(error: unknown): void {
    this.logger.warn(
      {
        event: 'password_reset_mail',
        result: 'unavailable',
        category: error instanceof AppException ? error.code : 'unknown',
      },
      'password reset mail not sent',
    );
  }

  private async notify(email: string): Promise<void> {
    try {
      await this.mail.sendNotice(email, 'password_changed');
    } catch (error) {
      this.logger.warn(
        {
          event: 'password_changed_notice',
          result: 'unavailable',
          reason:
            error instanceof MailUnavailableError ? error.reason : 'unknown',
        },
        'password change notice not sent',
      );
    }
  }

  private refuseReset(reason: string, userId?: string | null): never {
    this.logger.warn(
      {
        event: 'password_reset',
        result: 'refused',
        reason,
        ...(userId ? { userId } : {}),
      },
      'password reset refused',
    );
    throw new ChallengeRejected('invalid_challenge', reason);
  }
}
