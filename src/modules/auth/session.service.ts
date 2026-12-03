import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';
import { classifyDbError } from '@/core/errors/db-errors';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import { AuthSessions } from './auth-sessions';
import { TokenService, type TokenPair } from './tokens/token.service';

type Refusal =
  | 'user_inactive'
  | 'revoked'
  | 'reuse_detected'
  | 'concurrent_refresh';

/**
 * Spec 1.2 §1.3.4–1.3.5, amended by issue #26 (D89–D92). Refresh checks the token against the
 * user (status, session version) and its server-side session, then **rotates**: the used refresh
 * token is spent, and replaying it revokes the session. Logout revokes the session the cookies
 * name. No token is ever stored; the session row holds only its state.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger('Auth');

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly tokens: TokenService,
    private readonly sessions: AuthSessions,
    private readonly limiter: RateLimiter,
  ) {}

  /**
   * A new pair, or `401 invalid_session`. A database failure propagates to the error filter as
   * `503 service_unavailable` (spec: "503, not 401").
   *
   * One transaction, lock order user → session. The user row is locked `FOR SHARE`: refreshes of
   * different devices don't wait on each other, but one that overlaps an email change or a block
   * waits for it and then sees the new session version, so it can't hand out cookies that the
   * change already revoked (closes the race noted in D87).
   */
  async refresh(refreshToken: string | undefined): Promise<TokenPair> {
    const checked = this.tokens.verify('refresh', refreshToken);
    if (!checked.ok) this.refuse(checked.failure);
    const { sub: userId, sid, gen, sv } = checked.claims;

    const outcome = await this.db.transaction(
      async (
        manager,
      ): Promise<
        { ok: true; pair: TokenPair } | { ok: false; reason: Refusal }
      > => {
        const [user] = await manager.query<
          { status: string; session_version: number }[]
        >(
          `SELECT id, status, session_version FROM users WHERE id = $1 FOR SHARE`,
          [userId],
        );
        if (user?.status !== 'active')
          return { ok: false, reason: 'user_inactive' };
        // An email change or a block bumps the version, which ends every session (D83, D87).
        if (user.session_version !== sv)
          return { ok: false, reason: 'revoked' };
        const rotation = await this.sessions.rotate(
          manager,
          userId,
          sid,
          gen as number,
        );
        switch (rotation.kind) {
          case 'rotated':
            // Signed before commit: a signing failure rolls the rotation back (503), and the
            // client's token is still the current one.
            return {
              ok: true,
              pair: this.tokens.issuePair(
                userId,
                user.session_version,
                rotation.session,
              ),
            };
          case 'concurrent':
            return { ok: false, reason: 'concurrent_refresh' };
          case 'reuse':
            // Returned, not thrown: the revocation must commit.
            return { ok: false, reason: 'reuse_detected' };
          default:
            return { ok: false, reason: 'revoked' };
        }
      },
    );
    if (!outcome.ok) this.refuse(outcome.reason, userId, sid);

    this.logger.log(
      { event: 'refresh', result: 'success', userId, sessionId: sid },
      'session refreshed',
    );
    return outcome.pair;
  }

  /**
   * Revokes the session named by the refresh cookie, or else by the access cookie (D92). An
   * expired token still names its session; a forged or missing one names none. Always resolves
   * for the client: the cookies are cleared either way. A database outage is logged, and the
   * session then ends only at its own expiry; a bug still reaches the error filter.
   *
   * Only the revocation, the one write, is limited (`logout_ip`, D95): over the limit the session
   * is left to its own expiry, but the answer is still `204` with the cookies cleared, so a
   * shared IP can never keep someone signed in.
   */
  async logout(
    ip: string,
    refreshToken?: string,
    accessToken?: string,
  ): Promise<void> {
    const named =
      this.sessionOf('refresh', refreshToken) ??
      this.sessionOf('access', accessToken);
    if (!named) {
      this.logger.log(
        { event: 'logout', result: 'success', revoked: false },
        'cookies cleared',
      );
      return;
    }
    let revoked: boolean;
    try {
      const slot = await this.limiter.consume('logout_ip', [ip]);
      if (!slot.allowed) {
        this.logger.warn(
          {
            event: 'logout',
            result: 'rate_limited',
            userId: named.userId,
            sessionId: named.sid,
          },
          'logout over the limit; cookies cleared, session not revoked',
        );
        return;
      }
      revoked = await this.sessions.revoke(
        this.db.manager,
        named.userId,
        named.sid,
        'logout',
      );
    } catch (error) {
      if (classifyDbError(error)?.kind !== 'unavailable') throw error;
      this.logger.error(
        {
          event: 'logout',
          result: 'unavailable',
          category: 'database',
          userId: named.userId,
          sessionId: named.sid,
        },
        'logout could not revoke the session; cookies cleared',
      );
      return;
    }
    this.logger.log(
      {
        event: 'logout',
        result: 'success',
        revoked,
        userId: named.userId,
        sessionId: named.sid,
      },
      'session revoked',
    );
  }

  private sessionOf(
    use: 'refresh' | 'access',
    token: string | undefined,
  ): { userId: string; sid: string } | null {
    const checked = this.tokens.verify(use, token, { ignoreExpiry: true });
    return checked.ok
      ? { userId: checked.claims.sub, sid: checked.claims.sid }
      : null;
  }

  private refuse(category: string, userId?: string, sessionId?: string): never {
    this.logger.warn(
      { event: 'refresh', result: 'failure', category, userId, sessionId },
      'refresh refused',
    );
    throw new AppException('invalid_session');
  }
}
