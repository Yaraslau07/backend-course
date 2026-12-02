import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import { REFRESH_TTL_SECONDS } from './tokens/token.service';

/**
 * How long after a rotation the previous refresh token is treated as a parallel refresh from
 * another tab (refused, session kept) rather than a replay (session revoked) (D91).
 */
export const REUSE_GRACE_SECONDS = 10;

/** What a token pair is signed for: the session and, for refresh, its rotation step. */
export interface SessionRef {
  id: string;
  generation: number;
}

export type Rotation =
  | { kind: 'rotated'; session: SessionRef }
  /** The previous generation within the grace window: another tab won the race. */
  | { kind: 'concurrent' }
  /** An older generation: a spent token was replayed, so the session is revoked. */
  | { kind: 'reuse' }
  /** No such session for this user, or it is revoked or expired. */
  | { kind: 'invalid' };

export type RevokeReason = 'logout' | 'reuse_detected';

/**
 * Server-side sessions (issue #26, D90): one row per login, named by `sid` in both tokens. The
 * row stores no token, IP or user agent, only the session's state: its rotation step, expiry and
 * revocation. Every method runs in the caller's transaction (`manager`); lock order is user →
 * session.
 */
@Injectable()
export class AuthSessions {
  /** A new session at generation 0, expiring with its first refresh token. */
  async create(manager: EntityManager, userId: string): Promise<SessionRef> {
    const [row] = await manager.query<
      { id: string; refresh_generation: number }[]
    >(
      `INSERT INTO auth_sessions (user_id, expires_at)
       VALUES ($1, clock_timestamp() + make_interval(secs => $2))
       RETURNING id, refresh_generation`,
      [userId, REFRESH_TTL_SECONDS],
    );
    return { id: row.id, generation: row.refresh_generation };
  }

  /**
   * Refresh rotation (D91), under the session row's lock:
   * - the current generation moves one step on, and the expiry slides with the new token;
   * - the previous generation within `REUSE_GRACE_SECONDS` of the last rotation is a parallel
   *   refresh: refused, nothing changes;
   * - any other older generation is a replayed token: the whole session is revoked, so the copy
   *   the thief or the owner holds stops working too.
   */
  async rotate(
    manager: EntityManager,
    userId: string,
    sid: string,
    generation: number,
  ): Promise<Rotation> {
    const [row] = await manager.query<
      {
        refresh_generation: number;
        revoked: boolean;
        expired: boolean;
        recent: boolean;
      }[]
    >(
      `SELECT refresh_generation,
              revoked_at IS NOT NULL AS revoked,
              expires_at <= clock_timestamp() AS expired,
              last_used_at > clock_timestamp() - make_interval(secs => $3) AS recent
         FROM auth_sessions
        WHERE id = $1 AND user_id = $2
          FOR UPDATE`,
      [sid, userId, REUSE_GRACE_SECONDS],
    );
    if (!row || row.revoked || row.expired) return { kind: 'invalid' };
    if (generation === row.refresh_generation) {
      const next = await this.advance(manager, userId, sid);
      return next ? { kind: 'rotated', session: next } : { kind: 'invalid' };
    }
    if (generation > row.refresh_generation) return { kind: 'invalid' };
    if (generation === row.refresh_generation - 1 && row.recent)
      return { kind: 'concurrent' };
    await this.revoke(manager, userId, sid, 'reuse_detected');
    return { kind: 'reuse' };
  }

  /**
   * One rotation step on a live session, for a pair signed outside refresh (an email change
   * re-signs the caller's pair, D83). Null if the session is gone, revoked or expired.
   */
  async advance(
    manager: EntityManager,
    userId: string,
    sid: string,
  ): Promise<SessionRef | null> {
    const [rows] = await manager.query<
      [{ refresh_generation: number }[], number]
    >(
      `UPDATE auth_sessions
          SET refresh_generation = refresh_generation + 1,
              last_used_at = clock_timestamp(),
              expires_at = clock_timestamp() + make_interval(secs => $3)
        WHERE id = $1 AND user_id = $2
          AND revoked_at IS NULL AND expires_at > clock_timestamp()
        RETURNING refresh_generation`,
      [sid, userId, REFRESH_TTL_SECONDS],
    );
    return rows.length
      ? { id: sid, generation: rows[0].refresh_generation }
      : null;
  }

  /** Revokes a live session of this user; false if there was none to revoke. */
  async revoke(
    manager: EntityManager,
    userId: string,
    sid: string,
    reason: RevokeReason,
  ): Promise<boolean> {
    const [, count] = await manager.query<[unknown[], number]>(
      `UPDATE auth_sessions
          SET revoked_at = clock_timestamp(), revoked_reason = $3
        WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [sid, userId, reason],
    );
    return count > 0;
  }
}
