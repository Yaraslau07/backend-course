import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';
import { classifyDbError } from '@/core/errors/db-errors';
import { Ownership } from '@/core/authorization/ownership';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';
import { RbacAuthorizer } from '@/modules/rbac/rbac-authorizer';
import {
  lockRbacPolicy,
  assertRbacManagerRemains,
} from '@/modules/rbac/rbac-invariant';
import {
  ChallengeEngine,
  ChallengeRejected,
  type Outcome,
  type IssuedChallenge,
} from '@/modules/challenges/challenge-engine.service';
import {
  ObjectStorage,
  STORAGE_ADOPTION_LOCK,
} from '@/modules/storage/object-storage';
import { MailService, MailUnavailableError } from '@/core/mail/mail.service';
import { StepUpAuth } from '@/modules/auth/step-up';
import { AuthSessions } from '@/modules/auth/auth-sessions';
import { PasswordHasher } from '@/modules/auth/password-hasher';
import { PasswordWriter } from '@/modules/auth/password-writer';
import {
  TokenService,
  type TokenPair,
} from '@/modules/auth/tokens/token.service';
import { safeProfile, type ProfileRow, type SafeProfile } from './safe-profile';
import { PhotoNormalizer, type PhotoInput } from './photo-normalizer';
import {
  patchFields,
  normalizePatch,
  emailChangeInput,
  challengeInput,
  passwordChangeInput,
} from './update-input';
import { validateUserId } from './user-list-query';
import { uuidOrNull } from './user-ids';

const FIELDS =
  'id, email, display_name, photo_key, status, created_at, updated_at';
const uuid = uuidOrNull;

@Injectable()
export class UsersUpdateService {
  private readonly logger = new Logger('UsersUpdate');
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly ownership: Ownership,
    private readonly authorizer: RbacAuthorizer,
    private readonly challenges: ChallengeEngine,
    private readonly limiter: RateLimiter,
    private readonly storage: ObjectStorage,
    private readonly photos: PhotoNormalizer,
    private readonly stepUp: StepUpAuth,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
    private readonly sessions: AuthSessions,
    private readonly hasher: PasswordHasher,
    private readonly passwords: PasswordWriter,
  ) {}

  /**
   * Issue #25 (D96), the order of D84: owner, body, current password, and the new hash, all before
   * the transaction (no argon2 under a lock, D40). Then, under the user lock, the password is still
   * the one checked, the writer replaces it (session-version bump, open challenges ended), and this
   * session moves one step on and is re-signed before commit: every other device is signed out,
   * this one keeps working, as after an email change (D83). The owner is told, best effort.
   */
  async changePassword(
    actor: string,
    target: string,
    raw: unknown,
    sessionId: string,
  ): Promise<TokenPair> {
    this.self(actor, target, 'UsersUpdate.passwordChange');
    const { currentPassword, newPassword } = passwordChangeInput(raw);
    const verified = await this.stepUp.verify(
      actor,
      currentPassword,
      'UsersUpdate.passwordChange',
    );
    const hash = await this.hasher.hash(newPassword);
    const { pair, email } = await this.db.transaction(async (manager) => {
      const row = await this.lock(manager, actor);
      if (row.status !== 'active') throw new AppException('conflict');
      await this.stepUp.assertCurrent(manager, actor, verified);
      const version = await this.passwords.replace(manager, actor, hash);
      const session = await this.sessions.advance(manager, actor, sessionId);
      // The session ended meanwhile (logout elsewhere, reuse): nothing changes.
      if (!session) throw new AppException('invalid_session');
      return {
        pair: this.tokens.issuePair(actor, version, session),
        email: row.email,
      };
    });
    this.logger.log(
      {
        event: 'password_change',
        actorUserId: actor,
        result: 'success',
        sessionsRevoked: true,
      },
      'password changed',
    );
    void this.notify(email, 'password_changed');
    return pair;
  }

  async patch(
    actor: string,
    target: string,
    raw: unknown,
  ): Promise<SafeProfile> {
    const fields = patchFields(raw);
    await this.permit(actor, target, 'patch');
    if (Object.hasOwn(fields, 'status'))
      await this.authorizer.authorize(
        actor,
        'users',
        'update_any',
        'UsersUpdate.patchAdminFields',
      );
    const input = normalizePatch(fields);
    return this.audit(actor, target, 'patch', Object.keys(input), async () => {
      return this.db.transaction(async (manager) => {
        if (input.status !== undefined) await lockRbacPolicy(manager);
        const row = await this.lock(manager, target);
        this.editable(row);
        const sets: string[] = [];
        const values: unknown[] = [row.id];
        const add = (column: string, value: unknown) => {
          values.push(value);
          sets.push(`${column} = $${values.length}`);
        };
        if (
          input.displayName !== undefined &&
          input.displayName !== row.display_name
        )
          add('display_name', input.displayName);
        const statusChanged =
          input.status !== undefined && input.status !== row.status;
        if (statusChanged) add('status', input.status);
        // A block ends every session for good: without the bump, tokens from before the block
        // (a stolen 30-day refresh included) would work again after an unblock (D83, D87).
        if (statusChanged && input.status === 'blocked')
          sets.push('session_version = session_version + 1');
        if (!sets.length) return this.view(row);
        const [[updated]] = await manager.query<[ProfileRow[], number]>(
          `UPDATE users SET ${sets.join(', ')}, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${FIELDS}`,
          values,
        );
        if (statusChanged && input.status === 'blocked') {
          await assertRbacManagerRemains(manager);
          // Every open challenge ends with the block, so none survives an unblock (D100).
          for (const scenario of [
            'login',
            'email_change',
            'deletion',
            'password_reset',
          ] as const)
            await this.challenges.consumeOutstanding(
              manager,
              scenario,
              row.id,
              'user_inactive',
            );
        }
        if (statusChanged) {
          await manager.query(
            `UPDATE rbac_policy_state SET version = version + 1, updated_at = clock_timestamp() WHERE id = 1`,
          );
          this.logger.log(
            {
              event: 'user_status',
              actorUserId: actor,
              targetUserId: row.id,
              from: row.status,
              to: input.status,
            },
            'user status changed',
          );
        }
        return this.view(updated);
      });
    });
  }

  /**
   * Spec 1.5 §1.3.2, with the current password first (issue #27, D84): owner, body, password, then
   * the transaction. After the challenge mail, the current address gets a warning (D85).
   */
  async startEmail(
    actor: string,
    target: string,
    raw: unknown,
  ): Promise<Record<string, unknown>> {
    this.self(actor, target);
    const { newEmail: address, password } = emailChangeInput(raw);
    const verified = await this.stepUp.verify(
      actor,
      password,
      'UsersUpdate.emailChange',
    );
    const outcome = await this.db.transaction(
      async (
        manager,
      ): Promise<
        Outcome<{ issued: IssuedChallenge; address: string; current: string }>
      > => {
        const row = await this.lock(manager, actor);
        if (row.status !== 'active') return this.inactive(manager, actor);
        await this.stepUp.assertCurrent(manager, actor, verified);
        if (row.email === address) throw new AppException('conflict');
        const [occupied] = await manager.query<{ id: string }[]>(
          `SELECT id FROM users WHERE email = $1`,
          [address],
        );
        if (occupied) throw new AppException('email_taken');
        const issued = await this.challenges.issue(manager, 'email_change', {
          userId: actor,
          method: this.config.get('EMAIL_CHANGE_METHOD'),
          newEmail: address,
        });
        if (!issued.ok) return issued;
        await this.emailBudget(manager, actor);
        return {
          ok: true,
          value: { issued: issued.value, address, current: row.email },
        };
      },
    );
    // The warning goes out once the challenge is committed, whether or not its own mail gets
    // through: a challenge kept after an SMTP failure can still be resent and confirmed (D87).
    if (outcome.ok)
      void this.notify(outcome.value.current, 'email_change_requested');
    return this.deliver(outcome);
  }

  async resendEmail(
    actor: string,
    target: string,
    raw: unknown,
  ): Promise<Record<string, unknown>> {
    this.self(actor, target);
    const input = challengeInput(raw, true);
    if (!('challengeId' in input)) throw new AppException('bad_request');
    const outcome = await this.db.transaction(
      async (
        manager,
      ): Promise<Outcome<{ issued: IssuedChallenge; address: string }>> => {
        const row = await this.lock(manager, actor);
        if (row.status !== 'active') return this.inactive(manager, actor);
        const issued = await this.challenges.resend(manager, 'email_change', {
          userId: actor,
          challengeId: input.challengeId,
          userEligible: true,
        });
        if (!issued.ok) return issued;
        const [challenge] = await manager.query<{ new_email: string }[]>(
          `SELECT new_email FROM email_change_challenges WHERE id = $1 AND user_id = $2`,
          [issued.value.id, actor],
        );
        await this.emailBudget(manager, actor);
        return {
          ok: true,
          value: { issued: issued.value, address: challenge.new_email },
        };
      },
    );
    return this.deliver(outcome);
  }

  /**
   * Spec 1.5 §1.3.3, plus issue #27 (D83, D85): the same savepoint that changes the address bumps
   * the session version, which revokes every earlier token of the user. A new pair for this client
   * is signed inside the transaction, so a signing failure rolls the change back. After commit, the
   * old address is told, best effort.
   */
  async confirmEmail(
    actor: string,
    target: string,
    raw: unknown,
    sessionId: string,
  ): Promise<{ profile: SafeProfile; pair: TokenPair }> {
    this.self(actor, target);
    const input = challengeInput(raw);
    const outcome = await this.db.transaction(
      async (
        manager,
      ): Promise<
        Outcome<{ profile: SafeProfile; pair: TokenPair; previous: string }>
      > => {
        const row = await this.lock(manager, actor);
        if (row.status !== 'active') return this.inactive(manager, actor);
        const checked = await this.challenges.confirm(manager, 'email_change', {
          userId: actor,
          userEligible: true,
          ...('token' in input
            ? { token: input.token }
            : { challengeId: input.challengeId, code: input.code! }),
        });
        if (!checked.ok) return checked;
        await manager.query('SAVEPOINT email_update');
        try {
          if (
            !(await this.challenges.claim(
              manager,
              'email_change',
              checked.value.id,
              'confirmed',
            ))
          )
            throw new AppException('invalid_challenge');
          const [[updated]] = await manager.query<
            [(ProfileRow & { session_version: number })[], number]
          >(
            `UPDATE users SET email = $2, session_version = session_version + 1, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${FIELDS}, session_version`,
            [actor, checked.value.newEmail],
          );
          // Secrets already mailed to the old address must die with it: an open login challenge
          // would otherwise sign in whoever holds the old mailbox, at the new session version,
          // and an open reset link would let them set the password (D100). Inside the savepoint,
          // so an email_conflict rolls this back too.
          for (const scenario of [
            'login',
            'deletion',
            'password_reset',
          ] as const)
            await this.challenges.consumeOutstanding(
              manager,
              scenario,
              actor,
              'replaced',
            );
          // The confirming device keeps its session (D90): one rotation step on, at the new
          // version. If the session ended meanwhile (logout elsewhere, reuse), nothing changes:
          // the savepoint rolls back and the refusal is returned, so it is logged (D95).
          const session = await this.sessions.advance(
            manager,
            actor,
            sessionId,
          );
          if (!session) {
            await manager.query('ROLLBACK TO SAVEPOINT email_update');
            await manager.query('RELEASE SAVEPOINT email_update');
            return {
              ok: false,
              error: new ChallengeRejected('invalid_session', 'session_ended'),
            };
          }
          // Before commit: a signing failure (503) rolls the change back and the code stays usable.
          const pair = this.tokens.issuePair(
            actor,
            updated.session_version,
            session,
          );
          await manager.query('RELEASE SAVEPOINT email_update');
          return {
            ok: true,
            value: { profile: this.view(updated), pair, previous: row.email },
          };
        } catch (error) {
          const dbError = classifyDbError(error);
          if (
            dbError?.kind !== 'unique_violation' ||
            dbError.constraint !== 'uq_users_email'
          )
            throw error;
          await manager.query('ROLLBACK TO SAVEPOINT email_update');
          await this.challenges.claim(
            manager,
            'email_change',
            checked.value.id,
            'email_conflict',
          );
          await manager.query('RELEASE SAVEPOINT email_update');
          return {
            ok: false,
            error: new ChallengeRejected('email_taken', 'email_conflict'),
          };
        }
      },
    );
    this.logger.log(
      {
        event: 'email_change_confirm',
        actorUserId: actor,
        result: outcome.ok ? 'success' : 'refused',
        ...(outcome.ok
          ? { sessionsRevoked: true }
          : { reason: outcome.error.reason }),
      },
      'email confirmation finished',
    );
    if (!outcome.ok) throw outcome.error;
    void this.notify(outcome.value.previous, 'email_changed');
    return { profile: outcome.value.profile, pair: outcome.value.pair };
  }

  async upload(
    actor: string,
    target: string,
    load: () => Promise<PhotoInput>,
  ): Promise<SafeProfile> {
    await this.permit(actor, target, 'photo');
    const [before] = await this.db.query<ProfileRow[]>(
      `SELECT ${FIELDS} FROM users WHERE id = $1`,
      [uuid(target)],
    );
    if (!before) throw new AppException('not_found');
    this.editable(before);
    const bytes = await this.photos.normalize(await load());
    const key = `${randomBytes(16).toString('hex')}.webp`;
    let stored = false;
    return this.audit(actor, target, 'photo_upload', [], async () => {
      try {
        return await this.db.transaction(async (manager) => {
          // Protect adoption against the >1h orphan sweep without serializing concurrent uploads.
          await manager.query('SELECT pg_advisory_xact_lock_shared($1)', [
            STORAGE_ADOPTION_LOCK,
          ]);
          if ((await this.storage.write(key, bytes)) !== 'stored')
            throw new AppException('service_unavailable');
          stored = true;
          const row = await this.lock(manager, target);
          this.editable(row);
          const [[updated]] = await manager.query<[ProfileRow[], number]>(
            `UPDATE users SET photo_key = $2, updated_at = clock_timestamp() WHERE id = $1 RETURNING ${FIELDS}`,
            [row.id, key],
          );
          if (row.photo_key)
            await this.enqueue(manager, row.photo_key, 'photo_replaced');
          return this.view(updated);
        });
      } catch (error) {
        if (stored) {
          // A lost COMMIT acknowledgement may mean adoption succeeded. Never delete a referenced key.
          try {
            await this.db.transaction(async (manager) => {
              // Wait for any in-flight COMMIT/rollback on the original target before checking
              // adoption. An unlocked MVCC read could still see the pre-COMMIT reference.
              await manager.query(
                'SELECT id FROM users WHERE id = $1 FOR UPDATE',
                [uuid(target)],
              );
              const [reference] = await manager.query<{ id: string }[]>(
                `SELECT id FROM users WHERE photo_key = $1 LIMIT 1`,
                [key],
              );
              if (!reference) await this.storage.delete(key);
            });
          } catch {
            this.logger.warn(
              { category: 'upload_rollback_cleanup' },
              'deferred orphan reconciliation required',
            );
          }
        }
        throw error;
      }
    });
  }

  async clearPhoto(actor: string, target: string): Promise<void> {
    await this.permit(actor, target, 'photo');
    await this.audit(actor, target, 'photo_clear', [], () =>
      this.db.transaction(async (manager) => {
        const row = await this.lock(manager, target);
        this.editable(row);
        if (!row.photo_key) return;
        await manager.query(
          `UPDATE users SET photo_key = NULL, updated_at = clock_timestamp() WHERE id = $1`,
          [row.id],
        );
        await this.enqueue(manager, row.photo_key, 'photo_cleared');
      }),
    );
  }
  /**
   * Best effort (D85), and not awaited: the request already succeeded, so the response (with the
   * new cookies, on confirm) must not wait up to the mail timeout. A failure is logged and
   * swallowed; it never rejects. The log carries the notice and the safe failure reason (D34),
   * never the address.
   */
  private async notify(
    to: string,
    notice: 'email_change_requested' | 'email_changed' | 'password_changed',
  ): Promise<void> {
    try {
      await this.mail.sendNotice(to, notice);
    } catch (error) {
      this.logger.warn(
        {
          event:
            notice === 'password_changed'
              ? 'password_changed_notice'
              : 'email_change_notice',
          notice,
          result: 'unavailable',
          reason:
            error instanceof MailUnavailableError ? error.reason : 'unknown',
        },
        'old-address notice not sent',
      );
    }
  }
  private async permit(
    actor: string,
    target: string,
    operation: string,
  ): Promise<void> {
    validateUserId(target);
    await this.ownership.selfOr(
      actor,
      target,
      'users',
      'update_any',
      `UsersUpdate.${operation}`,
    );
  }
  private self(
    actor: string,
    target: string,
    operation = 'UsersUpdate.emailChange',
  ): void {
    validateUserId(target);
    this.ownership.assertOwner(actor, target, operation);
  }
  private async lock(
    manager: EntityManager,
    target: string,
  ): Promise<ProfileRow> {
    const [row] = await manager.query<ProfileRow[]>(
      `SELECT ${FIELDS} FROM users WHERE id = $1 FOR UPDATE`,
      [uuid(target)],
    );
    if (!row) throw new AppException('not_found');
    return row;
  }
  private editable(row: ProfileRow): void {
    if (row.status !== 'active' && row.status !== 'blocked')
      throw new AppException('conflict');
  }
  private view(row: ProfileRow): SafeProfile {
    return safeProfile(row, this.config.get('PUBLIC_API_BASE_URL'));
  }
  private async emailBudget(
    manager: EntityManager,
    actor: string,
  ): Promise<void> {
    const slot = await this.limiter.consume(
      'email_change_emails',
      [actor],
      manager,
    );
    if (!slot.allowed)
      throw new AppException('too_many_requests', {
        retryAfterSeconds: slot.retryAfterSeconds,
      });
  }
  private async inactive(
    manager: EntityManager,
    actor: string,
  ): Promise<Outcome<never>> {
    await this.challenges.consumeOutstanding(
      manager,
      'email_change',
      actor,
      'user_inactive',
    );
    return {
      ok: false,
      error: new ChallengeRejected('invalid_session', 'user_inactive'),
    };
  }
  private async deliver(
    outcome: Outcome<{ issued: IssuedChallenge; address: string }>,
  ): Promise<Record<string, unknown>> {
    if (!outcome.ok) throw outcome.error;
    await this.challenges.deliver(outcome.value.address, outcome.value.issued);
    return this.challenges.accepted(outcome.value.issued);
  }
  private async enqueue(
    manager: EntityManager,
    key: string,
    reason: 'photo_replaced' | 'photo_cleared',
  ): Promise<void> {
    const [job] = await manager.query<{ id: string }[]>(
      `INSERT INTO storage_cleanup_jobs (storage_key, reason) VALUES ($1, $2) RETURNING id`,
      [key, reason],
    );
    this.logger.log(
      { event: 'storage_cleanup_created', jobId: job.id, reason },
      'storage cleanup queued',
    );
  }
  private async audit<T>(
    actor: string,
    target: string,
    operation: string,
    fields: string[],
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await work();
      this.logger.log(
        {
          event: 'user_update',
          actorUserId: actor,
          targetUserId: target,
          operation,
          fields,
          result: 'success',
        },
        'user update finished',
      );
      return result;
    } catch (error) {
      const dbError = classifyDbError(error);
      this.logger.warn(
        {
          event: 'user_update',
          actorUserId: actor,
          targetUserId: target,
          operation,
          fields,
          result: 'failure',
          category:
            error instanceof AppException
              ? error.code
              : (dbError?.kind ?? 'dependency'),
        },
        'user update failed',
      );
      if (
        dbError?.kind === 'unique_violation' &&
        dbError.constraint === 'uq_users_email'
      )
        throw new AppException('email_taken');
      throw error;
    }
  }
}
