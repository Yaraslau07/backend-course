import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';
import { logsIds } from '@/core/logging/id-redaction';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import { PASSWORD_MAX_LENGTH, PasswordHasher } from './password-hasher';

const POLICY = 'reauth_failures';

/**
 * The current password from a request body, exactly as sent (never trimmed or normalized, D40), or
 * `400 bad_request`. Only its shape is checked: the policy applies when a password is set, and any
 * string up to the maximum may be compared. The maximum bounds the argon2 work, as at login.
 */
export function stepUpPassword(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    [...value].length > PASSWORD_MAX_LENGTH
  )
    throw new AppException('bad_request');
  return value;
}

/**
 * Issue #27 (D84): a signed-in user confirms their current password before starting an email
 * change or a deletion challenge, so a stolen session alone can't take over or delete the account.
 *
 * Runs before the flow's transaction, so argon2 never runs while a row lock is held (D40). Failures
 * are limited per user with the failure-only pattern (D37): a slot is reserved before the hash and
 * given back unless the answer is a decided `403`.
 */
@Injectable()
export class StepUpAuth {
  private readonly logger = new Logger('StepUp');

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly hasher: PasswordHasher,
    private readonly limiter: RateLimiter,
  ) {}

  /**
   * The hash the password matched, for `assertCurrent()` inside the flow's transaction; or `403
   * reauthentication_failed`, or `429` once 5 failures in 15 minutes are used up.
   */
  async verify(
    userId: string,
    password: string,
    operation: string,
  ): Promise<string> {
    const key = [userId];
    const slot = await this.limiter.consume(POLICY, key);
    if (!slot.allowed) {
      this.event(operation, userId, 'rate_limited');
      throw new AppException('too_many_requests', {
        retryAfterSeconds: slot.retryAfterSeconds,
      });
    }
    let hash: string | null;
    let matches: boolean;
    try {
      const [row] = await this.db.query<{ password_hash: string | null }[]>(
        `SELECT password_hash FROM users WHERE id = $1`,
        [userId],
      );
      hash = row?.password_hash ?? null;
      // The guard only lets an active user this far, and only a deleted one has no hash.
      matches = hash !== null && (await this.hasher.verify(hash, password));
    } catch (error) {
      // Undecided (an outage, a bug): the attempt doesn't count against the user.
      await this.limiter.release(POLICY, key);
      throw error;
    }
    if (matches && hash !== null) {
      // Released exactly once (a second release could drop another attempt's counted hit). A
      // failed release doesn't fail a right password: the slot just stays used (D86, D87).
      try {
        await this.limiter.release(POLICY, key);
      } catch (error) {
        this.logger.warn(
          {
            event: 'step_up',
            operation,
            result: 'release_failed',
            error: error instanceof Error ? error.name : 'unknown',
          },
          'step-up slot not released',
        );
      }
      this.event(operation, userId, 'success');
      return hash;
    }
    this.event(operation, userId, 'failure');
    throw new AppException('reauthentication_failed');
  }

  /**
   * Inside the flow's transaction, after the user row is locked: the password checked before the
   * transaction is still the current one: a change, reset or admin reset that committed in
   * between (issue #25) makes this a 403, at the cost of one indexed comparison.
   */
  async assertCurrent(
    manager: EntityManager,
    userId: string,
    verifiedHash: string,
  ): Promise<void> {
    const rows = await manager.query<unknown[]>(
      `SELECT 1 AS ok FROM users WHERE id = $1 AND password_hash = $2`,
      [userId, verifiedHash],
    );
    if (rows.length === 0) throw new AppException('reauthentication_failed');
  }

  /** Operation and result; the user id except for deletion (spec 1.6 §1.5). Never the password. */
  private event(operation: string, userId: string, result: string): void {
    const fields = {
      event: 'step_up',
      operation,
      result,
      ...(logsIds(operation) ? { userId } : {}),
    };
    if (result === 'success') this.logger.log(fields, 'step-up passed');
    else this.logger.warn(fields, 'step-up refused');
  }
}
