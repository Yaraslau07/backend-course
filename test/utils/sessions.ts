import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import { AuthSessions } from '@/modules/auth/auth-sessions';
import {
  type TokenPair,
  TokenService,
} from '@/modules/auth/tokens/token.service';

/**
 * A token pair signed like a real login: a new server-side session (issue #26) at the user's
 * current session version. No password check, no rate limit.
 */
export async function pairFor(
  app: NestFastifyApplication,
  userId: string,
): Promise<TokenPair> {
  const db = app.get(DataSource);
  const [user] = await db.query<{ session_version: number }[]>(
    `SELECT session_version FROM users WHERE id = $1`,
    [userId],
  );
  const session = await app.get(AuthSessions).create(db.manager, userId);
  return app
    .get(TokenService)
    .issuePair(userId, user?.session_version ?? 0, session);
}
