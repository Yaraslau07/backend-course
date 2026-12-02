import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import type { AppConfig } from '@/core/config/config.types';
import { MailService } from '@/core/mail/mail.service';
import { type JwtClaims, signJwt } from '@/modules/auth/tokens/jwt';

import { codeFrom, createUser, decodeJwt, ip, PASSWORD } from './utils/auth';
import { createTestApp } from './utils/create-test-app';
import { pairFor } from './utils/sessions';
import { LogCapture } from './utils/log-capture';
import { countMail, waitForMail, waitForMailCount } from './utils/mailpit';
import { resetRateLimits } from './utils/rate-limits';
import { type Actor, actorWithRoles, ensureBootstrapped } from './utils/rbac';

/**
 * Issue #27: the current password before an email change or a deletion challenge (D84), other
 * sessions revoked by an email change (D83), and the old address told about it (D85).
 */
const logs = new LogCapture();
const WRONG = `wrong password ${randomUUID().slice(0, 8)} 1`;
const sensitive: string[] = [PASSWORD, WRONG];
let app: NestFastifyApplication;
let config: AppConfig;
let db: DataSource;

beforeAll(async () => {
  ({ app, config } = await createTestApp({ logs }));
  db = app.get(DataSource);
  await ensureBootstrapped(app);
});
beforeEach(async () => resetRateLimits(app));
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  logs.expectNoLeaks(config, sensitive);
  await app.close();
});

const address = () => {
  const value = `step-up-${randomUUID()}@example.com`;
  sensitive.push(value);
  return value;
};

async function member(): Promise<Actor> {
  const actor = await actorWithRoles(app, ['user']);
  sensitive.push(actor.email);
  return actor;
}

const post = (
  url: string,
  cookies: Record<string, string> | undefined,
  payload?: Record<string, unknown>,
) =>
  app.inject({
    method: 'POST',
    url,
    cookies,
    ...(payload === undefined ? {} : { payload }),
    remoteAddress: ip(),
  });

const startEmail = (actor: Actor, newEmail: string, password = PASSWORD) =>
  post(`/users/${actor.id}/email-change`, actor.cookies, {
    newEmail,
    password,
  });
const startDeletion = (actor: Actor, password = PASSWORD) =>
  post(`/users/${actor.id}/deletion-challenge`, actor.cookies, { password });
const profile = (actor: Actor, access: string) =>
  app.inject({
    method: 'GET',
    url: `/users/${actor.id}`,
    cookies: { access_token: access },
    remoteAddress: ip(),
  });
const refresh = (token: string) =>
  post('/auth/refresh', { refresh_token: token });

/** Starts an email change and returns what confirming it needs. */
async function begin(actor: Actor) {
  const next = address();
  const res = await startEmail(actor, next);
  expect(res.statusCode).toBe(202);
  const code = codeFrom((await waitForMail(next)).text);
  sensitive.push(code);
  return {
    next,
    code,
    challengeId: res.json<{ challengeId: string }>().challengeId,
  };
}
const confirmEmail = (
  actor: Actor,
  cookies: Record<string, string>,
  attempt: { challengeId: string; code: string },
) =>
  post(`/users/${actor.id}/email-change/confirm`, cookies, {
    challengeId: attempt.challengeId,
    code: attempt.code,
  });

const cookie = (
  res: { cookies: { name: string; value: string }[] },
  name: string,
) => res.cookies.find((c) => c.name === name)?.value;

async function sessionVersion(userId: string): Promise<number> {
  const [row] = await db.query<{ session_version: number }[]>(
    `SELECT session_version FROM users WHERE id = $1`,
    [userId],
  );
  return row.session_version;
}

describe('step-up password (issue #27, D84)', () => {
  it('email change: a wrong password is 403 with no challenge and no mail', async () => {
    const actor = await member();
    const next = address();
    const res = await startEmail(actor, next, WRONG);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'reauthentication_failed' });
    const rows = await db.query<unknown[]>(
      `SELECT id FROM email_change_challenges WHERE user_id = $1`,
      [actor.id],
    );
    expect(rows).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await countMail(next)).toBe(0);
    expect(await countMail(actor.email)).toBe(0);
  });

  it('email change: a missing password is 400', async () => {
    const actor = await member();
    const res = await post(`/users/${actor.id}/email-change`, actor.cookies, {
      newEmail: address(),
    });
    expect(res.statusCode).toBe(400);
  });

  it('deletion challenge: a wrong password is 403 with no challenge', async () => {
    const actor = await member();
    const res = await startDeletion(actor, WRONG);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'reauthentication_failed' });
    const rows = await db.query<unknown[]>(
      `SELECT id FROM deletion_challenges WHERE user_id = $1`,
      [actor.id],
    );
    expect(rows).toEqual([]);
  });

  it('allows 5 failures per user in 15 minutes across both flows, then refuses even the right password', async () => {
    const actor = await member();
    for (let n = 0; n < 3; n++)
      expect((await startEmail(actor, address(), WRONG)).statusCode).toBe(403);
    for (let n = 0; n < 2; n++)
      expect((await startDeletion(actor, WRONG)).statusCode).toBe(403);
    for (const res of [
      await startEmail(actor, address()),
      await startDeletion(actor),
    ]) {
      expect(res.statusCode).toBe(429);
      expect(res.json()).toMatchObject({ code: 'too_many_requests' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    }
  });

  it('a right password gives its slot back', async () => {
    const actor = await member();
    const codes: string[] = [];
    for (let n = 0; n < 7; n++) {
      const res = await startDeletion(actor);
      codes.push(
        n === 0 ? String(res.statusCode) : res.json<{ code: string }>().code,
      );
    }
    // The first issues; the rest pass the password and stop at the 60 s cooldown.
    expect(codes).toEqual(['202', ...Array<string>(6).fill('resend_cooldown')]);
  });

  it('logs the step-up without the password or, for deletion, the user id', async () => {
    const actor = await member();
    expect((await startDeletion(actor, WRONG)).statusCode).toBe(403);
    const entry = logs
      .lines()
      .filter((line) => line.event === 'step_up')
      .at(-1);
    expect(entry).toMatchObject({
      operation: 'UsersDeletion.challenge',
      result: 'failure',
    });
    expect(JSON.stringify(entry)).not.toContain(actor.id);
  });
});

describe('an email change revokes other sessions (issue #27, D83)', () => {
  it('kills every earlier access and refresh token and hands the confirming client a new pair', async () => {
    const actor = await member();
    const otherDevice = await pairFor(app, actor.id);
    const attempt = await begin(actor);

    const res = await confirmEmail(actor, actor.cookies, attempt);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ email: attempt.next });
    const access = cookie(res, 'access_token')!;
    const next = cookie(res, 'refresh_token')!;
    expect(access).toBeDefined();
    expect(next).toBeDefined();
    expect(await sessionVersion(actor.id)).toBe(1);

    expect((await profile(actor, actor.cookies.access_token)).statusCode).toBe(
      401,
    );
    expect((await profile(actor, otherDevice.access)).statusCode).toBe(401);
    expect((await refresh(otherDevice.refresh)).statusCode).toBe(401);

    expect((await profile(actor, access)).statusCode).toBe(200);
    expect((await refresh(next)).statusCode).toBe(204);
  });

  it('logs a revoked token as its own category', async () => {
    const actor = await member();
    const old = actor.cookies.access_token;
    await db.query(
      `UPDATE users SET session_version = session_version + 1 WHERE id = $1`,
      [actor.id],
    );
    const res = await profile(actor, old);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'invalid_session' });
    expect(
      logs
        .lines()
        .some(
          (entry) =>
            entry.event === 'access_check' && entry.category === 'revoked',
        ),
    ).toBe(true);
  });

  it('reads a token without sv as version 0 (its session must still be live, D93)', async () => {
    const actor = await member();
    const now = Math.floor(Date.now() / 1000);
    const { sid } = decodeJwt((await pairFor(app, actor.id)).access)
      .payload as {
      sid: string;
    };
    const legacy = signJwt(
      {
        sub: actor.id,
        iss: config.JWT_ISSUER,
        aud: config.JWT_AUDIENCE,
        iat: now,
        exp: now + 900,
        token_use: 'access',
        sid,
      } as Omit<JwtClaims, 'sv'> as JwtClaims,
      config.JWT_ACCESS_SECRET,
    );
    expect((await profile(actor, legacy)).statusCode).toBe(200);
    await db.query(`UPDATE users SET session_version = 1 WHERE id = $1`, [
      actor.id,
    ]);
    expect((await profile(actor, legacy)).statusCode).toBe(401);
  });

  it('keeps sessions when the confirm is refused because the address was taken', async () => {
    const actor = await member();
    const attempt = await begin(actor);
    await createUser(app, { email: attempt.next });
    const res = await confirmEmail(actor, actor.cookies, attempt);
    expect(res.statusCode).toBe(409);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await sessionVersion(actor.id)).toBe(0);
    expect((await profile(actor, actor.cookies.access_token)).statusCode).toBe(
      200,
    );
  });
});

describe('a block ends sessions for good (D87)', () => {
  it('a refresh token from before a block does not work after the unblock', async () => {
    const actor = await member();
    const admin = await actorWithRoles(app, ['admin']);
    const before = await pairFor(app, actor.id);
    const patch = (status: string) =>
      app.inject({
        method: 'PATCH',
        url: `/users/${actor.id}`,
        cookies: admin.cookies,
        payload: { status },
        remoteAddress: ip(),
      });
    expect((await patch('blocked')).statusCode).toBe(200);
    expect((await patch('active')).statusCode).toBe(200);
    expect(await sessionVersion(actor.id)).toBe(1);
    expect((await refresh(before.refresh)).statusCode).toBe(401);
    expect((await profile(actor, before.access)).statusCode).toBe(401);
  });
});

describe('secrets mailed to the old address die with it (issue #27 review)', () => {
  it('an open login challenge sent to the old address no longer signs in after the change', async () => {
    const other = await createTestApp({
      logs,
      env: { LOGIN_EMAIL_CONFIRMATION_ENABLED: 'true' },
    });
    try {
      const actor = await actorWithRoles(other.app, ['user']);
      sensitive.push(actor.email);
      const login = await other.app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { email: actor.email, password: PASSWORD },
        remoteAddress: ip(),
      });
      expect(login.statusCode).toBe(202);
      const { attemptId } = login.json<{ attemptId: string }>();
      const loginCode = codeFrom((await waitForMail(actor.email)).text);
      sensitive.push(loginCode);

      const next = address();
      const started = await other.app.inject({
        method: 'POST',
        url: `/users/${actor.id}/email-change`,
        cookies: actor.cookies,
        payload: { newEmail: next, password: PASSWORD },
        remoteAddress: ip(),
      });
      expect(started.statusCode).toBe(202);
      const code = codeFrom((await waitForMail(next)).text);
      sensitive.push(code);
      const confirmed = await other.app.inject({
        method: 'POST',
        url: `/users/${actor.id}/email-change/confirm`,
        cookies: actor.cookies,
        payload: {
          challengeId: started.json<{ challengeId: string }>().challengeId,
          code,
        },
        remoteAddress: ip(),
      });
      expect(confirmed.statusCode).toBe(200);

      const stale = await other.app.inject({
        method: 'POST',
        url: '/auth/login/confirm',
        payload: { attemptId, code: loginCode },
        remoteAddress: ip(),
      });
      expect(stale.statusCode).toBe(400);
      expect(stale.json()).toMatchObject({ code: 'invalid_challenge' });
      expect(stale.headers['set-cookie']).toBeUndefined();
      const [row] = await db.query<{ consumed_reason: string }[]>(
        `SELECT consumed_reason FROM login_challenges WHERE id = $1`,
        [attemptId],
      );
      expect(row.consumed_reason).toBe('replaced');
    } finally {
      await other.app.close();
    }
  });
});

describe('the old address is told (issue #27, D85)', () => {
  it('gets a warning when a change is requested and a notice when it is done, without the new address', async () => {
    const actor = await member();
    const attempt = await begin(actor);
    const warning = await waitForMail(actor.email);
    expect(warning.text).toMatch(/requested/i);

    expect((await confirmEmail(actor, actor.cookies, attempt)).statusCode).toBe(
      200,
    );
    const notice = await waitForMailCount(actor.email, 2);
    expect(notice.text).toMatch(/signed out/i);
    for (const mail of [warning, notice]) {
      expect(mail.text).not.toContain(attempt.next);
      expect(mail.html).not.toContain(attempt.next);
      expect(mail.text).not.toContain(attempt.code);
    }
  });

  it('keeps the change when the notice cannot be sent', async () => {
    const actor = await member();
    const attempt = await begin(actor);
    jest
      .spyOn(app.get(MailService), 'sendNotice')
      .mockRejectedValue(new Error('smtp down'));
    const res = await confirmEmail(actor, actor.cookies, attempt);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ email: attempt.next });
    // The notice isn't awaited by the response, so its failure is logged a moment later.
    const logged = () =>
      logs
        .lines()
        .some(
          (entry) =>
            entry.event === 'email_change_notice' &&
            entry.result === 'unavailable',
        );
    for (let n = 0; n < 50 && !logged(); n++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logged()).toBe(true);
  });
});
