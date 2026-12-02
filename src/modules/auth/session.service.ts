import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';

import type { UserSession } from './access-authenticator';
import { AuthSessions } from './auth-sessions';
import { TokenService, type TokenPair } from './tokens/token.service';

/**
 * Spec 1.2 §1.3.4–1.3.5. Sessions are not stored: refresh checks the token against the user's
 * current status and session version, then signs a new pair; the used refresh stays valid until
 * its own exp or the user's next version bump (no rotation tracking, no denylist, D83). Logout
 * only clears cookies, so it needs nothing here.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger('Auth');

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly tokens: TokenService,
    private readonly sessions: AuthSessions,
  ) {}

  /**
   * A new pair, or `401 invalid_session`. A database failure propagates to the error filter as
   * `503 service_unavailable` (spec: "503, not 401").
   */
  async refresh(refreshToken: string | undefined): Promise<TokenPair> {
    const checked = this.tokens.verify('refresh', refreshToken);
    if (!checked.ok) this.refuse(checked.failure);
    const userId = checked.claims.sub;

    const rows = await this.db.query<UserSession[]>(
      `SELECT id, status, session_version FROM users WHERE id = $1`,
      [userId],
    );
    if (rows[0]?.status !== 'active') this.refuse('user_inactive', userId);
    // An email change bumps the version, which ends every session signed before it (D83).
    if (rows[0].session_version !== checked.claims.sv)
      this.refuse('revoked', userId);

    const pair = this.tokens.issuePair(userId, rows[0].session_version, {
      id: '',
      generation: 0,
    });
    this.logger.log(
      { event: 'refresh', result: 'success', userId },
      'session refreshed',
    );
    return pair;
  }

  logout(refreshToken?: string, accessToken?: string): Promise<void> {
    void [refreshToken, accessToken, this.sessions];
    this.logger.log({ event: 'logout', result: 'success' }, 'cookies cleared');
    return Promise.resolve();
  }

  private refuse(category: string, userId?: string): never {
    this.logger.warn(
      { event: 'refresh', result: 'failure', category, userId },
      'refresh refused',
    );
    throw new AppException('invalid_session');
  }
}
