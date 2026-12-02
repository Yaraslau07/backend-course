import { createHmac, randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import type { AppConfig } from '@/core/config/config.types';
import { AuthSessionRetention } from '@/modules/auth/auth-session-retention';
import type { TokenPair } from '@/modules/auth/tokens/token.service';

import { decodeJwt, ip } from './utils/auth';
import { createTestApp } from './utils/create-test-app';
import { LogCapture } from './utils/log-capture';
import { resetRateLimits } from './utils/rate-limits';
import { type Actor, actorWithRoles, ensureBootstrapped } from './utils/rbac';
import { pairFor } from './utils/sessions';

/**
 * Issue #26: server-side sessions (D90). A refresh rotates its token and a replayed one revokes
 * the session (D91); logout revokes the session it names, even after the access cookie is gone
 * (D92); tokens from before the sessions existed no longer work (D93).
 */
const logs = new LogCapture();
const sent: string[] = [];
let app: NestFastifyApplication;
let config: AppConfig;
let db: DataSource;

beforeAll(async () => {
  ({ app, config } = await createTestApp({ logs }));
  db = app.get(DataSource);
  await ensureBootstrapped(app);
});
beforeEach(async () => resetRateLimits(app));
afterAll(async () => {
  logs.expectNoLeaks(config, sent);
  await app.close();
});

const remember = (pair: TokenPair) => {
  sent.push(pair.access, pair.refresh);
  return pair;
};
async function device(actor: Actor): Promise<TokenPair> {
  return remember(await pairFor(app, actor.id));
}
const sidOf = (token: string) => decodeJwt(token).payload.sid as string;

const refresh = (token: string) =>
  app.inject({
    method: 'POST',
    url: '/auth/refresh',
    cookies: { refresh_token: token },
    remoteAddress: ip(),
  });
const logout = (cookies: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url: '/auth/logout',
    cookies,
    remoteAddress: ip(),
  });
const profile = (actor: Actor, access: string) =>
  app.inject({
    method: 'GET',
    url: `/users/${actor.id}`,
    cookies: { access_token: access },
    remoteAddress: ip(),
  });

function next(res: Awaited<ReturnType<typeof refresh>>): TokenPair {
  expect(res.statusCode).toBe(204);
  const get = (name: string) =>
    res.cookies.find((cookie) => cookie.name === name)!.value;
  return remember({
    access: get('access_token'),
    refresh: get('refresh_token'),
  });
}

async function session(sid: string) {
  const [row] = await db.query<
    { refresh_generation: number; revoked_reason: string | null }[]
  >(
    `SELECT refresh_generation, revoked_reason FROM auth_sessions WHERE id = $1`,
    [sid],
  );
  return row;
}
/** Moves the last rotation out of the 10 s grace window (D91). */
const ageRotation = (sid: string) =>
  db.query(
    `UPDATE auth_sessions SET last_used_at = last_used_at - interval '11 seconds' WHERE id = $1`,
    [sid],
  );

describe('refresh rotation (D90, D91)', () => {
  it('rotates: one generation per refresh, same session, and the used token is spent', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const first = await device(actor);
    const second = next(await refresh(first.refresh));

    expect(sidOf(second.refresh)).toBe(sidOf(first.refresh));
    expect(decodeJwt(second.refresh).payload.gen).toBe(1);
    expect((await session(sidOf(first.refresh))).refresh_generation).toBe(1);
    expect((await profile(actor, second.access)).statusCode).toBe(200);
  });

  it('a replayed token after the grace window revokes the whole session, newest tokens included', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const stolen = await device(actor);
    const current = next(await refresh(stolen.refresh));
    await ageRotation(sidOf(stolen.refresh));

    const replay = await refresh(stolen.refresh);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'invalid_session' });
    expect(await session(sidOf(stolen.refresh))).toMatchObject({
      revoked_reason: 'reuse_detected',
    });
    expect((await refresh(current.refresh)).statusCode).toBe(401);
    expect((await profile(actor, current.access)).statusCode).toBe(401);
    expect(
      logs
        .lines()
        .some(
          (line) =>
            line.event === 'refresh' && line.category === 'reuse_detected',
        ),
    ).toBe(true);
  });

  it('a token two generations old is reuse even within the window', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const oldest = await device(actor);
    const middle = next(await refresh(oldest.refresh));
    next(await refresh(middle.refresh));

    expect((await refresh(oldest.refresh)).statusCode).toBe(401);
    expect(await session(sidOf(oldest.refresh))).toMatchObject({
      revoked_reason: 'reuse_detected',
    });
  });

  it('two tabs refreshing at once: one gets the new pair, the other a 401, and the session lives on', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const shared = await device(actor);

    const results = await Promise.all([
      refresh(shared.refresh),
      refresh(shared.refresh),
    ]);
    expect(results.map((res) => res.statusCode).sort()).toEqual([204, 401]);
    const winner = next(results.find((res) => res.statusCode === 204)!);
    expect(await session(sidOf(shared.refresh))).toMatchObject({
      revoked_reason: null,
    });
    expect((await refresh(winner.refresh)).statusCode).toBe(204);
  });

  it('refuses an expired session even with an unexpired token', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const pair = await device(actor);
    await db.query(
      `UPDATE auth_sessions SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [sidOf(pair.refresh)],
    );
    expect((await refresh(pair.refresh)).statusCode).toBe(401);
    expect((await profile(actor, pair.access)).statusCode).toBe(401);
  });
});

describe('logout revokes (D92)', () => {
  it("ends this device's access and refresh tokens at once, and leaves other devices alone", async () => {
    const actor = await actorWithRoles(app, ['user']);
    const laptop = await device(actor);
    const phone = await device(actor);

    const res = await logout({
      access_token: laptop.access,
      refresh_token: laptop.refresh,
    });
    expect(res.statusCode).toBe(204);
    expect(await session(sidOf(laptop.refresh))).toMatchObject({
      revoked_reason: 'logout',
    });
    expect((await profile(actor, laptop.access)).statusCode).toBe(401);
    expect((await refresh(laptop.refresh)).statusCode).toBe(401);

    expect((await profile(actor, phone.access)).statusCode).toBe(200);
    expect((await refresh(phone.refresh)).statusCode).toBe(204);
  });

  it('works with the refresh cookie alone, after the access cookie has expired', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const pair = await device(actor);

    expect((await logout({ refresh_token: pair.refresh })).statusCode).toBe(
      204,
    );
    expect(await session(sidOf(pair.refresh))).toMatchObject({
      revoked_reason: 'logout',
    });
  });

  it('works with the access cookie alone', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const pair = await device(actor);

    expect((await logout({ access_token: pair.access })).statusCode).toBe(204);
    expect((await refresh(pair.refresh)).statusCode).toBe(401);
  });

  it('is idempotent and touches nothing for a forged token', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const pair = await device(actor);
    expect((await logout({ refresh_token: pair.refresh })).statusCode).toBe(
      204,
    );
    expect((await logout({ refresh_token: pair.refresh })).statusCode).toBe(
      204,
    );

    const other = await device(actor);
    const [head, , signature] = other.refresh.split('.');
    const forged = `${head}.${Buffer.from(
      JSON.stringify({
        ...decodeJwt(other.refresh).payload,
        sid: randomUUID(),
      }),
    ).toString('base64url')}.${signature}`;
    expect((await logout({ refresh_token: forged })).statusCode).toBe(204);
    expect(await session(sidOf(other.refresh))).toMatchObject({
      revoked_reason: null,
    });
  });
});

describe('tokens from before sessions existed (D93)', () => {
  it('are refused: a token without sid is a claims failure', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const now = Math.floor(Date.now() / 1000);
    const b64 = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString('base64url');
    const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
      sub: actor.id,
      iss: config.JWT_ISSUER,
      aud: config.JWT_AUDIENCE,
      iat: now,
      exp: now + 900,
      token_use: 'access',
      sv: 0,
    })}`;
    const legacy = `${input}.${createHmac(
      'sha256',
      Buffer.from(config.JWT_ACCESS_SECRET, 'base64url'),
    )
      .update(input)
      .digest('base64url')}`;
    sent.push(legacy);
    expect((await profile(actor, legacy)).statusCode).toBe(401);
  });
});

describe('session retention (D90)', () => {
  it('deletes rows revoked or expired more than 30 days ago, and keeps the rest', async () => {
    const actor = await actorWithRoles(app, ['user']);
    const old = await device(actor);
    const recent = await device(actor);
    const live = await device(actor);
    await db.query(
      `UPDATE auth_sessions SET revoked_at = clock_timestamp() - interval '31 days', revoked_reason = 'logout' WHERE id = $1`,
      [sidOf(old.refresh)],
    );
    await db.query(
      `UPDATE auth_sessions SET revoked_at = clock_timestamp() - interval '1 day', revoked_reason = 'logout' WHERE id = $1`,
      [sidOf(recent.refresh)],
    );

    expect(await app.get(AuthSessionRetention).run()).toBeGreaterThanOrEqual(1);
    expect(await session(sidOf(old.refresh))).toBeUndefined();
    expect(await session(sidOf(recent.refresh))).toBeDefined();
    expect(await session(sidOf(live.refresh))).toBeDefined();
  });
});
