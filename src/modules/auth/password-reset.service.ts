import { randomBytes } from 'node:crypto';

import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';
import { classifyDbError } from '@/core/errors/db-errors';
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
import { validateUserId } from '@/modules/users/user-list-query';
import { uuidOrNull } from '@/modules/users/user-ids';

import { PasswordHasher } from './password-hasher';
import { PasswordWriter } from './password-writer';

const SCENARIO = 'password_reset';
const BUDGET = 'password_reset_emails';
/**
 * Always a link (D100). A 6-digit code would be named by the email alone, so anyone who knows an
 * address could guess it (5 tries per challenge, a new challenge a minute) or use up the owner's
 * tries. A link's token is 32 random bytes and has no attempt counter to exhaust.
 */
const METHOD = 'magic_link';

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
 * email and carries no challenge id, and it is sent before any lookup: the challenge is issued and
 * mailed afterwards, so a real account does no more work before answering than an unknown one,
 * and a cooldown or an exhausted mail budget simply sends nothing. The reset is by link only
 * (D100), and every refusal is the same `400 invalid_challenge`. Lock order: user → challenge.
 */
@Injectable()
export class PasswordResetService implements BeforeApplicationShutdown {
  private readonly logger = new Logger('PasswordReset');
  /** Forgot work still running after its answer, awaited on shutdown (D100). */
  private readonly pending = new Set<Promise<void>>();

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly hasher: PasswordHasher,
    private readonly challenges: ChallengeEngine,
    private readonly limiter: RateLimiter,
    private readonly mail: MailService,
    private readonly writer: PasswordWriter,
  ) {}

  /** The same `202` body for every email; the work happens after the answer. */
  forgot(email: string): Record<string, unknown> {
    // Deferred, not just un-awaited: not even the first query runs before the answer is built.
    const work = new Promise<void>((resolve) =>
      setImmediate(() => void this.issueAndSend(email).finally(resolve)),
    );
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
    return {
      confirmationRequired: true,
      method: METHOD,
      expiresInSeconds: CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: CHALLENGE_RESEND_SECONDS,
    };
  }

  /**
   * Shutdown waits for forgot work already answered, before Nest closes the database
   * (`beforeApplicationShutdown` runs ahead of every module's `onApplicationShutdown`), so a
   * deploy doesn't drop a mail it already promised. The work never rejects.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  /**
   * `204`, or `400 invalid_challenge` for every refusal. The new password is hashed first, before
   * the token is even looked up, so an unknown one costs as much time as a real one; and outside
   * any transaction (D40). The reset doesn't sign in: the user logs in with the new password.
   */
  async reset(token: string, newPassword: string): Promise<void> {
    const hash = await this.hasher.hash(newPassword);
    const owner = await this.challenges.findUserId(this.db.manager, SCENARIO, {
      token,
    });
    if (!owner) this.refuseReset('not_found');

    const outcome = await this.db.transaction(
      async (manager): Promise<Outcome<{ email: string }>> => {
        const user = await this.lockUser(manager, 'id', owner);
        const checked = await this.challenges.confirm(manager, SCENARIO, {
          token,
          userId: owner,
          userEligible: user?.status === 'active',
        });
        // Returned, not thrown: a refusal that consumes the challenge must commit (D38).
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
        await this.writer.replace(manager, owner, hash);
        return { ok: true, value: { email: user!.email } };
      },
    );
    if (!outcome.ok) this.refuseReset(outcome.error.reason, owner);

    this.logger.log(
      {
        event: 'password_reset',
        result: 'success',
        userId: owner,
        sessionsRevoked: true,
      },
      'password reset',
    );
    void this.notify(outcome.value.email);
  }

  /**
   * D98: the guard has checked `users:update_any`. The password is replaced by the hash of a
   * random secret nobody keeps, so the old one stops working (someone who stole it can't just log
   * in again); every session ends; the user gets a reset link by mail. The admin never sees or
   * picks a password and gets no challenge id. The reset is committed before the mail, so a lost
   * mail is reported (`emailSent: false`), not a failure: the user can still use forgot.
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
        method: METHOD,
      });
      if (!created.ok) throw created.error;
      return { user: row, issued: created.value };
    });

    let emailSent = true;
    try {
      await this.challenges.deliver(user.email, issued);
    } catch (error) {
      // Only a mail failure (the engine's 503) is "not sent"; anything else is a bug to surface.
      if (!isMailFailure(error)) throw error;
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
   * a database failure and a lost mail are logged apart, by category, never with the address.
   */
  private async issueAndSend(email: string): Promise<void> {
    let attempt: { issued: IssuedChallenge; to: string } | string;
    try {
      attempt = await this.db.transaction(async (manager) => {
        const user = await this.lockUser(manager, 'email', email);
        if (!user) return 'not_found';
        if (user.status !== 'active') return 'user_inactive';
        const latest = await this.challenges.latest(manager, SCENARIO, user.id);
        if (latest?.outstanding && latest.age < CHALLENGE_RESEND_SECONDS)
          return 'cooldown';
        const slot = await this.limiter.consume(BUDGET, [user.id], manager);
        if (!slot.allowed) return 'email_budget';
        const issued = await this.challenges.issue(manager, SCENARIO, {
          userId: user.id,
          method: METHOD,
        });
        return issued.ok
          ? { issued: issued.value, to: user.email }
          : issued.error.reason;
      });
    } catch (error) {
      this.logger.error(
        {
          event: 'password_forgot',
          result: 'failed',
          category: classifyDbError(error)?.kind ?? 'unknown',
        },
        'password reset request failed',
      );
      return;
    }
    if (typeof attempt === 'string') {
      this.event('not_sent', attempt);
      return;
    }
    try {
      await this.challenges.deliver(attempt.to, attempt.issued);
    } catch (error) {
      this.mailLost(error);
      return;
    }
    this.event('sent');
  }

  private event(result: 'sent' | 'not_sent', reason?: string): void {
    this.logger.log(
      { event: 'password_forgot', result, ...(reason ? { reason } : {}) },
      'password reset requested',
    );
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

  private mailLost(error: unknown): void {
    this.logger.warn(
      {
        event: 'password_reset_mail',
        result: 'unavailable',
        category: isMailFailure(error) ? 'mail' : 'unknown',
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

/** `ChallengeEngine.deliver()` turns an SMTP failure into this 503; nothing else means "not sent". */
function isMailFailure(error: unknown): boolean {
  return error instanceof AppException && error.code === 'service_unavailable';
}
