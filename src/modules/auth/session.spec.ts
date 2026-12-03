import { randomBytes } from 'node:crypto';

import { Logger } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DataSource } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';

import { AccessAuthenticator } from './access-authenticator';
import { AuthCookies } from './auth-cookies';
import { LoginController } from './login.controller';
import type { LoginService } from './login.service';
import { SessionService } from './session.service';
import * as jwt from './tokens/jwt';
import { TokenService } from './tokens/token.service';

/**
 * Tokens, cookies, the access check and refresh with the database scripted. The real flows are in
 * test/session.e2e-spec.ts.
 */
const USER = '3f2b8f0e-6a1d-4c8e-9a51-0d7f6b2c1e44';
const SESSION = { id: '7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d', generation: 0 };
const values: Record<string, unknown> = {
  JWT_ACCESS_SECRET: randomBytes(32).toString('base64url'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('base64url'),
  JWT_ISSUER: 'issuer',
  JWT_AUDIENCE: 'audience',
  COOKIE_SECURE: true,
  COOKIE_SAME_SITE: 'strict',
};
const config = (overrides: Record<string, unknown> = {}) =>
  ({
    get: (key: string) => ({ ...values, ...overrides })[key],
  }) as unknown as ConfigService;

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return 'resolved';
}

function fakeReply() {
  const setCookie = jest.fn<
    unknown,
    [string, string, Record<string, unknown>]
  >();
  const reply = { setCookie, status: jest.fn() };
  setCookie.mockReturnValue(reply);
  reply.status.mockReturnValue(reply);
  return {
    reply: reply as unknown as FastifyReply,
    setCookie,
    status: reply.status,
  };
}

const requestWith = (cookies?: Record<string, string>) =>
  ({ cookies, ip: '203.0.113.1' }) as unknown as FastifyRequest;

function dbReturning(rows: unknown[] | Error) {
  const query = jest.fn(() =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
  );
  return { db: { query } as unknown as DataSource, query };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
});

afterEach(() => jest.restoreAllMocks());

describe('TokenService', () => {
  const tokens = new TokenService(config());

  it('signs a pair that verifies only as its own kind', () => {
    const pair = tokens.issuePair(USER, 0, SESSION);

    expect(tokens.verify('access', pair.access)).toMatchObject({
      ok: true,
      claims: { sub: USER, token_use: 'access' },
    });
    expect(tokens.verify('refresh', pair.refresh)).toMatchObject({
      ok: true,
      claims: { sub: USER, token_use: 'refresh' },
    });
    // Different keys: the other kind fails on its signature already.
    expect(tokens.verify('access', pair.refresh)).toEqual({
      ok: false,
      failure: 'signature',
    });
  });

  it("carries the user's session version in both tokens (issue #27, D83)", () => {
    const pair = tokens.issuePair(USER, 4, SESSION);

    expect(tokens.verify('access', pair.access)).toMatchObject({
      ok: true,
      claims: { sv: 4 },
    });
    expect(tokens.verify('refresh', pair.refresh)).toMatchObject({
      ok: true,
      claims: { sv: 4 },
    });
  });

  it('answers a signing failure with 503 service_unavailable', () => {
    jest.spyOn(jwt, 'signJwt').mockImplementation(() => {
      throw new Error('boom');
    });

    expect(() => tokens.issuePair(USER, 0, SESSION)).toThrow(AppException);
    try {
      tokens.issuePair(USER, 0, SESSION);
    } catch (error) {
      expect((error as AppException).code).toBe('service_unavailable');
    }
  });
});

describe('AuthCookies', () => {
  it('sets both cookies with the spec attributes', () => {
    const { reply, setCookie } = fakeReply();

    new AuthCookies(config()).set(reply, { access: 'A', refresh: 'R' });

    expect(setCookie.mock.calls).toEqual([
      [
        'access_token',
        'A',
        {
          httpOnly: true,
          secure: true,
          sameSite: 'strict',
          path: '/',
          maxAge: 900,
        },
      ],
      [
        'refresh_token',
        'R',
        {
          httpOnly: true,
          secure: true,
          sameSite: 'strict',
          path: '/auth',
          maxAge: 2_592_000,
        },
      ],
    ]);
  });

  it('uses SameSite=None when configured for a cross-site frontend', () => {
    const { reply, setCookie } = fakeReply();

    new AuthCookies(config({ COOKIE_SAME_SITE: 'none' })).set(reply, {
      access: 'A',
      refresh: 'R',
    });

    for (const call of setCookie.mock.calls) {
      expect(call[2]).toMatchObject({ sameSite: 'none', secure: true });
    }
  });

  it('clears both cookies with the same paths and attributes, and the refresh cookie at its old path too', () => {
    const { reply, setCookie } = fakeReply();

    new AuthCookies(config()).clear(reply);

    expect(
      setCookie.mock.calls.map(([name, value, options]) => [
        name,
        value,
        options,
      ]),
    ).toEqual([
      [
        'access_token',
        '',
        expect.objectContaining({ path: '/', maxAge: 0, httpOnly: true }),
      ],
      [
        'refresh_token',
        '',
        expect.objectContaining({ path: '/auth', maxAge: 0, httpOnly: true }),
      ],
      // Set before issue #26 with Path=/auth/refresh; a browser keeps it until cleared there (D92).
      [
        'refresh_token',
        '',
        expect.objectContaining({
          path: '/auth/refresh',
          maxAge: 0,
          httpOnly: true,
        }),
      ],
    ]);
  });

  it('reads a cookie, treating an empty or missing one as absent', () => {
    const cookies = new AuthCookies(config());

    expect(
      cookies.read(requestWith({ access_token: 'x' }), 'access_token'),
    ).toBe('x');
    expect(
      cookies.read(requestWith({ access_token: '' }), 'access_token'),
    ).toBeUndefined();
    expect(cookies.read(requestWith(), 'refresh_token')).toBeUndefined();
  });
});

describe('AccessAuthenticator', () => {
  const tokens = new TokenService(config());
  const cookies = new AuthCookies(config());
  const access = () => tokens.issuePair(USER, 0, SESSION).access;

  it('gives the user id of an active user and records it on the request', async () => {
    const request = requestWith({ access_token: access() });

    expect(
      await new AccessAuthenticator(
        dbReturning([
          { status: 'active', session_version: 0, session_ok: true },
        ]).db,
        tokens,
        cookies,
      ).authenticate(request),
    ).toBe(USER);
    expect(request.authUserId).toBe(USER);
    expect(request.authSessionId).toBe(SESSION.id);
  });

  it.each<[string, unknown]>([
    ['a revoked or expired session', false],
    ['a missing session', null],
  ])(
    'answers %s with 401, logged as revoked (issue #26)',
    async (_name, sessionOk) => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const auth = new AccessAuthenticator(
        dbReturning([
          { status: 'active', session_version: 0, session_ok: sessionOk },
        ]).db,
        tokens,
        cookies,
      );
      expect(
        await codeOf(() =>
          auth.authenticate(requestWith({ access_token: access() })),
        ),
      ).toBe('invalid_session');
      expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
        category: 'revoked',
      });
    },
  );

  it('reads the user and the session in one query, bound to both ids', async () => {
    const { db, query } = dbReturning([
      { status: 'active', session_version: 0, session_ok: true },
    ]);
    await new AccessAuthenticator(db, tokens, cookies).authenticate(
      requestWith({ access_token: access() }),
    );
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = (
      query.mock.calls as unknown as [string, unknown[]][]
    )[0];
    expect(sql).toContain('auth_sessions');
    expect(params).toEqual([USER, SESSION.id]);
  });

  it.each<[string, unknown[]]>([
    ['an absent user', []],
    [
      'a blocked user',
      [{ status: 'blocked', session_version: 0, session_ok: true }],
    ],
  ])('answers %s with 401 invalid_session', async (_name, rows) => {
    const auth = new AccessAuthenticator(dbReturning(rows).db, tokens, cookies);

    expect(
      await codeOf(() =>
        auth.authenticate(requestWith({ access_token: access() })),
      ),
    ).toBe('invalid_session');
  });

  it('selects the session version with the status, in the one user read', async () => {
    const { db, query } = dbReturning([
      { status: 'active', session_version: 0, session_ok: true },
    ]);

    await new AccessAuthenticator(db, tokens, cookies).authenticate(
      requestWith({ access_token: access() }),
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect((query.mock.calls as unknown[][])[0][0]).toContain(
      'session_version',
    );
  });

  it('answers a token from an older session version with 401, logged as revoked', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const auth = new AccessAuthenticator(
      dbReturning([{ status: 'active', session_version: 1, session_ok: true }])
        .db,
      tokens,
      cookies,
    );

    expect(
      await codeOf(() =>
        auth.authenticate(requestWith({ access_token: access() })),
      ),
    ).toBe('invalid_session');
    expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
      category: 'revoked',
    });
  });

  it('answers a bad token with 401 without touching the database', async () => {
    const { db, query } = dbReturning([
      { status: 'active', session_version: 0, session_ok: true },
    ]);
    const auth = new AccessAuthenticator(db, tokens, cookies);

    expect(await codeOf(() => auth.authenticate(requestWith()))).toBe(
      'invalid_session',
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('answers an unreadable user with 503 authorization_unavailable, never 401', async () => {
    const error = jest.spyOn(Logger.prototype, 'error');
    const down = Object.assign(new Error('connect failed'), {
      code: 'ECONNREFUSED',
    });
    const auth = new AccessAuthenticator(dbReturning(down).db, tokens, cookies);

    expect(
      await codeOf(() =>
        auth.authenticate(requestWith({ access_token: access() })),
      ),
    ).toBe('authorization_unavailable');
    expect((error.mock.calls as unknown[][])[0][0]).toMatchObject({
      category: 'users',
    });
  });

  it('lets an error that is not an outage through to the filter (a 500, not a 503)', async () => {
    const bug = new TypeError('boom');
    const auth = new AccessAuthenticator(dbReturning(bug).db, tokens, cookies);

    await expect(
      auth.authenticate(requestWith({ access_token: access() })),
    ).rejects.toBe(bug);
  });
});

describe('LoginController', () => {
  const pair = { access: 'A', refresh: 'R' };

  function controller(result: Awaited<ReturnType<LoginService['login']>>) {
    const login = {
      login: jest.fn().mockResolvedValue(result),
      confirm: jest.fn().mockResolvedValue(pair),
      resend: jest.fn().mockResolvedValue({ method: 'otp' }),
    } as unknown as LoginService;
    const refresh = jest.fn().mockResolvedValue(pair);
    const logout = jest.fn().mockResolvedValue(undefined);
    const sessions = {
      refresh,
      logout,
    } as unknown as SessionService;
    const cookies = {
      set: jest.fn<void, [FastifyReply, unknown]>(),
      clear: jest.fn<void, [FastifyReply]>(),
      read: jest.fn().mockReturnValue('R'),
    };
    return {
      controller: new LoginController(
        login,
        sessions,
        cookies as unknown as AuthCookies,
      ),
      cookies,
      refresh,
      logout,
    };
  }

  it('sets cookies and answers 204 for a direct login', async () => {
    const { controller: c, cookies } = controller({ kind: 'session', pair });
    const { reply, status } = fakeReply();

    expect(
      await c.signIn(
        { email: 'a@example.com', password: 'p' },
        requestWith(),
        reply,
      ),
    ).toBeUndefined();
    expect(cookies.set).toHaveBeenCalledWith(reply, pair);
    expect(status).toHaveBeenCalledWith(204);
  });

  it('answers 202 with the body and no cookies when confirmation is needed', async () => {
    const { controller: c, cookies } = controller({
      kind: 'challenge',
      body: { method: 'otp' },
    });
    const { reply, status } = fakeReply();

    expect(
      await c.signIn(
        { email: 'a@example.com', password: 'p' },
        requestWith(),
        reply,
      ),
    ).toEqual({ method: 'otp' });
    expect(status).toHaveBeenCalledWith(202);
    expect(cookies.set).not.toHaveBeenCalled();
  });

  it('sets cookies after confirm and refresh, and clears them on logout', async () => {
    const {
      controller: c,
      cookies,
      refresh,
      logout,
    } = controller({ kind: 'session', pair });
    const { reply } = fakeReply();

    await c.confirm({ attemptId: 'x', code: '123456' }, reply);
    await c.refresh(requestWith(), reply);
    await c.logout(requestWith(), reply);
    // Revokes the session named by the cookies (issue #26); `read` returns 'R' for both here.
    expect(logout).toHaveBeenCalledWith('203.0.113.1', 'R', 'R');
    expect(await c.resend({ attemptId: 'x' })).toEqual({ method: 'otp' });

    expect(cookies.set).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledWith('R');
    expect(cookies.clear).toHaveBeenCalledWith(reply);
  });
});
