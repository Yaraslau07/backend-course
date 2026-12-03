import { randomBytes, randomUUID } from 'node:crypto';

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

export type ResetRef =
  | { challengeId: string; code: string }
  | { token: string };

const SCENARIO = 'password_reset';
const BUDGET = 'password_reset_emails';

interface UserRow {
  id: string;
  email: string;
  status: string;
}

/** What a forgot or resend request did. Only `send` mails; every kind answers the same 202. */
type Attempt =
  | { kind: 'send'; email: string; issued: IssuedChallenge }
  | {
      kind: 'quiet';
      reason: string;
      challengeId: string;
      method: ChallengeMethod;
    };

/**
 * Issue #25. Forgot password (D97) and the admin reset (D98); the signed-in change is in the users
 * module, and all three write through `PasswordWriter` (D96).
 *
 * Forgot and resend never tell whether an account exists. Every request answers the same `202`
 * body; an email without an active account gets a random decoy `challengeId` that no reset can
 * use; a cooldown or an exhausted mail budget sends nothing instead of answering `429`; and the
 * mail is sent after the answer, so a real account doesn't answer more slowly. Every reset
 * refusal is the same `400 invalid_challenge`, so a decoy id can't be told from a real one by
 * guessing codes. Lock order: user → challenge.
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

  async forgot(email: string): Promise<Record<string, unknown>> {
    const attempt = await this.db.transaction(
      async (manager): Promise<Attempt> => {
        const [user] = await manager.query<UserRow[]>(
          `SELECT id, email, status FROM users WHERE email = $1 FOR UPDATE`,
          [email],
        );
        if (user?.status !== 'active')
          return this.decoy(user ? 'user_inactive' : 'not_found');
        const latest = await this.challenges.latest(manager, SCENARIO, user.id);
        const outstanding = latest?.outstanding ? latest : null;
        // Within the cooldown the last mail is still on its way: answer with its challenge.
        if (outstanding && outstanding.age < CHALLENGE_RESEND_SECONDS)
          return this.quiet('cooldown', outstanding.id, outstanding.method);
        if (!(await this.budget(manager, user.id)))
          return outstanding
            ? this.quiet('email_budget', outstanding.id, outstanding.method)
            : this.decoy('email_budget');
        const issued = await this.challenges.issue(manager, SCENARIO, {
          userId: user.id,
          method: this.method(),
        });
        // A refusal can only be the cooldown, ruled out above; stay quiet rather than reveal it.
        if (!issued.ok) return this.decoy(issued.error.reason);
        return { kind: 'send', email: user.email, issued: issued.value };
      },
    );
    return this.answer('password_forgot', attempt);
  }

  async resend(challengeId: string): Promise<Record<string, unknown>> {
    const userId = await this.challenges.findUserId(this.db.manager, SCENARIO, {
      challengeId,
    });
    if (!userId)
      return this.answer(
        'password_forgot_resend',
        this.quiet('not_found', challengeId, this.method()),
      );
    const attempt = await this.db.transaction(
      async (manager): Promise<Attempt> => {
        const user = await this.lockUser(manager, userId);
        const latest = await this.challenges.latest(manager, SCENARIO, userId);
        const method = latest?.method ?? this.method();
        if (user?.status !== 'active')
          return this.quiet('user_inactive', challengeId, method);
        // Only the user's current, unused challenge is resent, and only after the cooldown: the
        // engine would refuse the rest with codes a decoy can't give (409, 429).
        if (latest?.id !== challengeId || !latest.outstanding)
          return this.quiet('not_current', challengeId, method);
        if (latest.age < CHALLENGE_RESEND_SECONDS)
          return this.quiet('cooldown', challengeId, method);
        if (!(await this.budget(manager, userId)))
          return this.quiet('email_budget', challengeId, method);
        const issued = await this.challenges.resend(manager, SCENARIO, {
          challengeId,
          userId,
          userEligible: true,
        });
        if (!issued.ok)
          return this.quiet(issued.error.reason, challengeId, method);
        return { kind: 'send', email: user.email, issued: issued.value };
      },
    );
    return this.answer('password_forgot_resend', attempt);
  }

  /**
   * `204`, or `400 invalid_challenge` for every refusal. The new password is hashed first, before
   * the challenge is even looked up, so an unknown challenge costs as much time as a real one; and
   * outside any transaction (D40). The reset doesn't sign in: the user logs in with the new
   * password (D97).
   */
  async reset(ref: ResetRef, newPassword: string): Promise<void> {
    const hash = await this.hasher.hash(newPassword);
    const userId = await this.challenges.findUserId(
      this.db.manager,
      SCENARIO,
      ref,
    );
    if (!userId) this.refuseReset('not_found');

    const outcome = await this.db.transaction(
      async (manager): Promise<Outcome<{ email: string }>> => {
        const user = await this.lockUser(manager, userId);
        const checked = await this.challenges.confirm(manager, SCENARIO, {
          ...ref,
          userId,
          userEligible: user?.status === 'active',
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
        await this.writer.replace(manager, userId, hash);
        return { ok: true, value: { email: user!.email } };
      },
    );
    if (!outcome.ok) this.refuseReset(outcome.error.reason, userId);

    this.logger.log(
      {
        event: 'password_reset',
        result: 'success',
        userId,
        sessionsRevoked: true,
      },
      'password reset',
    );
    void this.notify(outcome.value.email);
  }

  /**
   * D98: the guard has checked `users:update_any`. The password is replaced by the hash of a
   * random secret nobody keeps, so the old one stops working (someone who stole it can't just log
   * in again); every session ends; the user gets a reset challenge by mail. The admin never sees
   * or picks a password and gets no challenge id. The reset is committed before the mail, so a
   * lost mail is reported (`emailSent: false`), not a failure: the user can still use forgot.
   */
  async adminReset(
    actor: string,
    target: string,
  ): Promise<{ emailSent: boolean }> {
    validateUserId(target);
    const unusable = await this.hasher.hash(
      randomBytes(32).toString('base64url'),
    );
    const { email, issued } = await this.db.transaction(async (manager) => {
      const user = await this.lockUser(manager, uuidOrNull(target));
      if (!user) throw new AppException('not_found');
      if (user.status !== 'active') throw new AppException('conflict');
      await this.writer.replace(manager, user.id, unusable);
      // The writer consumed any earlier reset challenge, so a new one can always be issued.
      const created = await this.challenges.issue(manager, SCENARIO, {
        userId: user.id,
        method: this.method(),
      });
      if (!created.ok) throw created.error;
      return { email: user.email, issued: created.value };
    });

    let emailSent = true;
    try {
      await this.challenges.deliver(email, issued);
    } catch (error) {
      emailSent = false;
      this.mailLost(error);
    }
    this.logger.log(
      {
        event: 'password_admin_reset',
        result: 'success',
        actorUserId: actor,
        targetUserId: target,
        sessionsRevoked: true,
        emailSent,
      },
      'password reset by an admin',
    );
    return { emailSent };
  }

  /* ---------- internals ---------- */

  private method(): ChallengeMethod {
    return this.config.get('PASSWORD_RESET_METHOD');
  }

  private async lockUser(
    manager: EntityManager,
    id: string | null,
  ): Promise<UserRow | undefined> {
    const [user] = await manager.query<UserRow[]>(
      `SELECT id, email, status FROM users WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return user;
  }

  /** One of the user's 5 reset mails an hour, counted in the transaction that issues it. */
  private async budget(
    manager: EntityManager,
    userId: string,
  ): Promise<boolean> {
    return (await this.limiter.consume(BUDGET, [userId], manager)).allowed;
  }

  private decoy(reason: string): Attempt {
    return this.quiet(reason, randomUUID(), this.method());
  }

  private quiet(
    reason: string,
    challengeId: string,
    method: ChallengeMethod,
  ): Attempt {
    return { kind: 'quiet', reason, challengeId, method };
  }

  /** The one 202 body every forgot and resend gets, with the same keys whatever happened. */
  private answer(event: string, attempt: Attempt): Record<string, unknown> {
    const [challengeId, method] =
      attempt.kind === 'send'
        ? [attempt.issued.id, attempt.issued.method]
        : [attempt.challengeId, attempt.method];
    this.logger.log(
      {
        event,
        result: attempt.kind === 'send' ? 'sent' : 'not_sent',
        ...(attempt.kind === 'quiet' ? { reason: attempt.reason } : {}),
      },
      'password reset requested',
    );
    // Not awaited: the answer must not wait for SMTP, or its timing would reveal the account.
    if (attempt.kind === 'send') void this.send(attempt.email, attempt.issued);
    return {
      confirmationRequired: true,
      method,
      challengeId,
      expiresInSeconds: CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: CHALLENGE_RESEND_SECONDS,
    };
  }

  private async send(email: string, issued: IssuedChallenge): Promise<void> {
    try {
      await this.challenges.deliver(email, issued);
    } catch (error) {
      this.mailLost(error);
    }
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

  private refuseReset(reason: string, userId?: string): never {
    this.logger.warn(
      { event: 'password_reset', result: 'refused', reason, userId },
      'password reset refused',
    );
    throw new ChallengeRejected('invalid_challenge', reason);
  }
}
