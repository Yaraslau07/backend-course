import { randomBytes } from 'node:crypto';

import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';
import type { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import { AuthSessions, REUSE_GRACE_SECONDS } from './auth-sessions';
import { SessionService } from './session.service';
import { TokenService } from './tokens/token.service';

/**
 * Issue #26 (D90–D92): server-side sessions, rotation with reuse detection, and logout that
 * revokes. The SQL itself runs against Postgres in test/session-rotation.e2e-spec.ts.
 */
const USER = '3f2b8f0e-6a1d-4c8e-9a51-0d7f6b2c1e44';
const SID = '7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const values: Record<string, unknown> = {
  JWT_ACCESS_SECRET: randomBytes(32).toString('base64url'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('base64url'),
  JWT_ISSUER: 'issuer',
  JWT_AUDIENCE: 'audience',
};
const config = {
  get: (key: string) => values[key],
} as unknown as ConfigService;
const tokens = new TokenService(config);

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return 'resolved';
}

let warn: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

/** A manager whose session row and update results are scripted. */
function sessionManager(
  row?: {
    refresh_generation: number;
    revoked: boolean;
    expired: boolean;
    recent: boolean;
  },
  updated?: number | null,
) {
  const query = jest.fn((sql: string): Promise<unknown> => {
    if (sql.startsWith('INSERT INTO auth_sessions'))
      return Promise.resolve([{ id: SID, refresh_generation: 0 }]);
    if (sql.includes('FROM auth_sessions') && sql.includes('FOR UPDATE'))
      return Promise.resolve(row ? [row] : []);
    if (sql.startsWith('UPDATE auth_sessions'))
      return Promise.resolve(
        updated === null
          ? [[], 0]
          : [[{ refresh_generation: updated ?? 1 }], 1],
      );
    return Promise.resolve([]);
  });
  return { manager: { query } as unknown as EntityManager, query };
}

describe('AuthSessions', () => {
  const sessions = new AuthSessions();
  const live = {
    refresh_generation: 2,
    revoked: false,
    expired: false,
    recent: false,
  };

  it('creates a session at generation 0 that expires with the refresh token', async () => {
    const m = sessionManager();
    expect(await sessions.create(m.manager, USER)).toEqual({
      id: SID,
      generation: 0,
    });
    const [sql, params] = m.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('expires_at');
    expect(params).toEqual([USER, 30 * 24 * 60 * 60]);
  });

  it('rotates a token of the current generation: one step up, expiry slides', async () => {
    const m = sessionManager(live, 3);
    expect(await sessions.rotate(m.manager, USER, SID, 2)).toEqual({
      kind: 'rotated',
      session: { id: SID, generation: 3 },
    });
    const update = (
      m.query.mock.calls as unknown as [string, unknown[]][]
    ).find(([sql]) => sql.startsWith('UPDATE auth_sessions'))!;
    expect(update[0]).toContain('refresh_generation = refresh_generation + 1');
    expect(update[0]).toContain('expires_at');
  });

  it(`treats the previous generation within ${REUSE_GRACE_SECONDS} s as a parallel refresh: no revocation`, async () => {
    const m = sessionManager({ ...live, recent: true });
    expect(await sessions.rotate(m.manager, USER, SID, 1)).toEqual({
      kind: 'concurrent',
    });
    expect(
      m.query.mock.calls.some(([sql]) =>
        sql.startsWith('UPDATE auth_sessions'),
      ),
    ).toBe(false);
  });

  it.each<[string, number, boolean]>([
    ['the previous generation after the grace window', 1, false],
    ['an older generation, even within the window', 0, true],
  ])(
    'revokes the whole session on reuse: %s',
    async (_name, generation, recent) => {
      const m = sessionManager({ ...live, recent });
      expect(await sessions.rotate(m.manager, USER, SID, generation)).toEqual({
        kind: 'reuse',
      });
      const update = (
        m.query.mock.calls as unknown as [string, unknown[]][]
      ).find(([sql]) => sql.startsWith('UPDATE auth_sessions'))!;
      expect(update[0]).toContain('revoked_at');
      expect(update[1]).toContain('reuse_detected');
    },
  );

  it.each<[string, Parameters<typeof sessionManager>[0]]>([
    ['a missing session', undefined],
    ['a revoked session', { ...live, revoked: true }],
    ['an expired session', { ...live, expired: true }],
  ])('refuses %s without changing it', async (_name, row) => {
    const m = sessionManager(row);
    expect(await sessions.rotate(m.manager, USER, SID, 2)).toEqual({
      kind: 'invalid',
    });
    expect(
      m.query.mock.calls.some(([sql]) =>
        sql.startsWith('UPDATE auth_sessions'),
      ),
    ).toBe(false);
  });

  it('refuses a generation from the future (never signed by us) as invalid', async () => {
    const m = sessionManager(live);
    expect(await sessions.rotate(m.manager, USER, SID, 9)).toEqual({
      kind: 'invalid',
    });
  });

  it('advances a live session for a re-signed pair, or says it is gone', async () => {
    expect(
      await sessions.advance(sessionManager(live, 3).manager, USER, SID),
    ).toEqual({ id: SID, generation: 3 });
    expect(
      await sessions.advance(sessionManager(live, null).manager, USER, SID),
    ).toBeNull();
  });

  it('revokes a session once, scoped to its user', async () => {
    const m = sessionManager(live, 3);
    expect(await sessions.revoke(m.manager, USER, SID, 'logout')).toBe(true);
    const [sql, params] = m.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('revoked_at IS NULL');
    expect(params).toEqual([SID, USER, 'logout']);
    expect(
      await sessions.revoke(
        sessionManager(live, null).manager,
        USER,
        SID,
        'logout',
      ),
    ).toBe(false);
  });
});

describe('SessionService.refresh (rotation)', () => {
  function setup(
    user: { status: string; session_version: number } | null,
    rotation: Awaited<ReturnType<AuthSessions['rotate']>>,
  ) {
    const query = jest.fn((sql: string) =>
      Promise.resolve(sql.includes('FROM users') && user ? [user] : []),
    );
    const manager = { query } as unknown as EntityManager;
    const transaction = jest.fn(
      (work: (m: EntityManager) => Promise<unknown>) => work(manager),
    );
    const sessions = {
      rotate: jest.fn().mockResolvedValue(rotation),
      revoke: jest.fn().mockResolvedValue(true),
    };
    const service = new SessionService(
      { query, transaction, manager } as unknown as DataSource,
      tokens,
      sessions as unknown as AuthSessions,
      {} as RateLimiter,
    );
    return { service, sessions, query, transaction };
  }
  const refresh = (generation = 2) =>
    tokens.issuePair(USER, 0, { id: SID, generation }).refresh;
  const active = { status: 'active', session_version: 0 };

  it('locks the user (shared) before the session, rotates, and signs the next generation', async () => {
    const s = setup(active, {
      kind: 'rotated',
      session: { id: SID, generation: 3 },
    });
    const pair = await s.service.refresh(refresh());
    expect((s.query.mock.calls[0] as [string])[0]).toContain('FOR SHARE');
    expect(s.sessions.rotate).toHaveBeenCalledWith(
      expect.anything(),
      USER,
      SID,
      2,
    );
    expect(tokens.verify('refresh', pair.refresh)).toMatchObject({
      ok: true,
      claims: { sid: SID, gen: 3, sv: 0 },
    });
    expect(tokens.verify('access', pair.access)).toMatchObject({
      ok: true,
      claims: { sid: SID },
    });
  });

  it.each<[string, Awaited<ReturnType<AuthSessions['rotate']>>, string]>([
    ['a replayed token', { kind: 'reuse' }, 'reuse_detected'],
    ['a parallel refresh', { kind: 'concurrent' }, 'concurrent_refresh'],
    ['a revoked or expired session', { kind: 'invalid' }, 'revoked'],
  ])(
    'answers %s with 401 invalid_session, logged by category',
    async (_name, rotation, category) => {
      const s = setup(active, rotation);
      expect(await codeOf(() => s.service.refresh(refresh()))).toBe(
        'invalid_session',
      );
      expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
        event: 'refresh',
        category,
      });
    },
  );

  it('checks status and session version before touching the session', async () => {
    for (const user of [
      null,
      { status: 'blocked', session_version: 0 },
      { status: 'active', session_version: 1 },
    ]) {
      const s = setup(user, { kind: 'invalid' });
      expect(await codeOf(() => s.service.refresh(refresh()))).toBe(
        'invalid_session',
      );
      expect(s.sessions.rotate).not.toHaveBeenCalled();
    }
  });

  it('refuses a bad token without a transaction', async () => {
    const s = setup(active, { kind: 'invalid' });
    expect(await codeOf(() => s.service.refresh(undefined))).toBe(
      'invalid_session',
    );
    expect(s.transaction).not.toHaveBeenCalled();
  });
});

describe('SessionService.logout (revocation)', () => {
  const IP = '203.0.113.9';
  function setup(
    revoke: jest.Mock = jest.fn().mockResolvedValue(true),
    allowed = true,
  ) {
    const sessions = { revoke };
    const manager = {} as EntityManager;
    const limiter = { consume: jest.fn().mockResolvedValue({ allowed }) };
    const service = new SessionService(
      { manager } as unknown as DataSource,
      tokens,
      sessions as unknown as AuthSessions,
      limiter as unknown as RateLimiter,
    );
    return { service, sessions, manager, limiter };
  }
  const pair = tokens.issuePair(USER, 0, { id: SID, generation: 4 });

  it('revokes the session named by the refresh cookie', async () => {
    const s = setup();
    await s.service.logout(IP, pair.refresh, undefined);
    expect(s.sessions.revoke).toHaveBeenCalledWith(
      s.manager,
      USER,
      SID,
      'logout',
    );
  });

  it('falls back to the access cookie when there is no refresh cookie', async () => {
    const s = setup();
    await s.service.logout(IP, undefined, pair.access);
    expect(s.sessions.revoke).toHaveBeenCalledWith(
      s.manager,
      USER,
      SID,
      'logout',
    );
  });

  it('accepts an expired but authentic token: the session is still named by it', async () => {
    const realNow = Date.now;
    jest.spyOn(Date, 'now').mockReturnValue(realNow() - 3600 * 1000);
    const old = tokens.issuePair(USER, 0, { id: SID, generation: 0 }).access;
    jest.spyOn(Date, 'now').mockImplementation(realNow);
    const s = setup();
    await s.service.logout(IP, undefined, old);
    expect(s.sessions.revoke).toHaveBeenCalled();
  });

  it('revokes nothing for missing or forged cookies, and still resolves', async () => {
    const s = setup();
    await expect(s.service.logout(IP, undefined, undefined)).resolves.toBe(
      undefined,
    );
    await expect(s.service.logout(IP, 'junk', 'a.b.c')).resolves.toBe(
      undefined,
    );
    expect(s.sessions.revoke).not.toHaveBeenCalled();
  });

  it('still answers when the database is down (cookies are cleared anyway), logging the outage', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    const s = setup(
      jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('down'), { code: 'ECONNREFUSED' }),
        ),
    );
    await expect(s.service.logout(IP, pair.refresh, undefined)).resolves.toBe(
      undefined,
    );
    expect((error.mock.calls as unknown[][])[0][0]).toMatchObject({
      event: 'logout',
      result: 'unavailable',
    });
  });

  it('over the limit, revokes nothing but still resolves, so the cookies are cleared (D95)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const s = setup(undefined, false);
    await expect(s.service.logout(IP, pair.refresh, undefined)).resolves.toBe(
      undefined,
    );
    expect(s.limiter.consume).toHaveBeenCalledWith('logout_ip', [IP]);
    expect(s.sessions.revoke).not.toHaveBeenCalled();
    expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
      event: 'logout',
      result: 'rate_limited',
    });
    warn.mockRestore();
  });

  it('counts only logouts that name a session', async () => {
    const s = setup();
    await s.service.logout(IP, 'junk', undefined);
    expect(s.limiter.consume).not.toHaveBeenCalled();
  });

  it('lets a bug through instead of hiding it', async () => {
    const bug = new TypeError('boom');
    const s = setup(jest.fn().mockRejectedValue(bug));
    await expect(s.service.logout(IP, pair.refresh, undefined)).rejects.toBe(
      bug,
    );
  });
});
