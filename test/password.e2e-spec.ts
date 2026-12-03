import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { DataSource } from 'typeorm';

import type { AppConfig } from '@/core/config/config.types';
import type { TokenPair } from '@/modules/auth/tokens/token.service';

import {
  codeFrom,
  createUser,
  ip,
  PASSWORD,
  parseSetCookies,
  tokenFrom,
} from './utils/auth';
import { createTestApp } from './utils/create-test-app';
import { LogCapture } from './utils/log-capture';
import {
  countMail,
  hasMail,
  waitForMail,
  waitForMailCount,
} from './utils/mailpit';
import { resetRateLimits } from './utils/rate-limits';
import { type Actor, actorWithRoles, ensureBootstrapped } from './utils/rbac';
import { pairFor } from './utils/sessions';

/**
 * Issue #25 (D96–D98): change password (current password, other devices signed out), forgot
 * password (a challenge that reveals no account), and an admin reset (the old password stops
 * working and the user gets the reset mail).
 */
const logs = new LogCapture();
const NEW_PASSWORD = `new password ${randomUUID().slice(0, 8)} 2`;
const WRONG = `wrong password ${randomUUID().slice(0, 8)} 1`;
const sensitive: string[] = [PASSWORD, NEW_PASSWORD, WRONG];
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
  logs.expectNoLeaks(config, sensitive);
  await app.close();
});

const remember = <T extends string>(value: T): T => {
  sensitive.push(value);
  return value;
};
const rememberPair = (pair: TokenPair) => {
  remember(pair.access);
  remember(pair.refresh);
  return pair;
};

async function member(): Promise<Actor> {
  const actor = await actorWithRoles(app, ['user']);
  remember(actor.email);
  remember(actor.cookies.access_token);
  return actor;
}

const post = (
  url: string,
  payload?: Record<string, unknown>,
  cookies?: Record<string, string>,
  remoteAddress = ip(),
) =>
  app.inject({
    method: 'POST',
    url,
    cookies,
    ...(payload === undefined ? {} : { payload }),
    remoteAddress,
  });

const login = (email: string, password: string) =>
  post('/auth/login', { email, password });
const profile = (userId: string, access: string) =>
  app.inject({
    method: 'GET',
    url: `/users/${userId}`,
    cookies: { access_token: access },
    remoteAddress: ip(),
  });
const refresh = (token: string) =>
  post('/auth/refresh', undefined, { refresh_token: token });

async function challengesOf(table: string, userId: string) {
  return db.query<{ id: string; consumed_reason: string | null }[]>(
    `SELECT id, consumed_reason FROM ${table} WHERE user_id = $1 ORDER BY created_at`,
    [userId],
  );
}

describe('POST /users/:userId/password (change, D96)', () => {
  const change = (
    actor: Actor,
    body: Record<string, unknown>,
    cookies = actor.cookies,
  ) => post(`/users/${actor.id}/password`, body, cookies);

  it('changes the password, keeps this device signed in with new cookies, and signs out every other device', async () => {
    const actor = await member();
    const phone = rememberPair(await pairFor(app, actor.id));

    const res = await change(actor, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(204);
    const cookies = parseSetCookies(res.headers['set-cookie']);
    const access = remember(cookies.get('access_token')!.value);
    remember(cookies.get('refresh_token')!.value);

    expect((await profile(actor.id, access)).statusCode).toBe(200);
    expect(
      (await profile(actor.id, actor.cookies.access_token)).statusCode,
    ).toBe(401);
    expect((await profile(actor.id, phone.access)).statusCode).toBe(401);
    expect((await refresh(phone.refresh)).statusCode).toBe(401);

    expect((await login(actor.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(actor.email, NEW_PASSWORD)).statusCode).toBe(204);
    const notice = await waitForMail(actor.email);
    expect(notice.subject).toMatch(/password was changed/i);
    expect(notice.text).not.toContain(NEW_PASSWORD);
  });

  it('refuses a wrong current password with 403 reauthentication_failed, and the 6th failure with 429', async () => {
    const actor = await member();
    for (let i = 0; i < 5; i++) {
      const res = await change(actor, {
        currentPassword: WRONG,
        newPassword: NEW_PASSWORD,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'reauthentication_failed' });
    }
    expect(
      (
        await change(actor, {
          currentPassword: WRONG,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(429);
    expect((await login(actor.email, PASSWORD)).statusCode).toBe(204);
  });

  it.each([
    [
      'a weak new password',
      { currentPassword: PASSWORD, newPassword: 'short1' },
    ],
    ['no digit', { currentPassword: PASSWORD, newPassword: 'no digits here' }],
    ['a missing field', { newPassword: NEW_PASSWORD }],
    [
      'an extra field',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, email: 'x@y.z' },
    ],
  ])('answers %s with 400 and changes nothing', async (_, body) => {
    const actor = await member();
    expect((await change(actor, body)).statusCode).toBe(400);
    expect((await login(actor.email, PASSWORD)).statusCode).toBe(204);
  });

  it("refuses someone else's account with 403 before any password check", async () => {
    const actor = await member();
    const other = await member();
    const res = await post(
      `/users/${other.id}/password`,
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      actor.cookies,
    );
    expect(res.statusCode).toBe(403);
    expect((await login(other.email, PASSWORD)).statusCode).toBe(204);
  });

  it('ends the challenges the old password started (login, email change, deletion)', async () => {
    const actor = await member();
    const started = await post(
      `/users/${actor.id}/deletion-challenge`,
      { password: PASSWORD },
      actor.cookies,
    );
    expect(started.statusCode).toBe(202);

    expect(
      (
        await change(actor, {
          currentPassword: PASSWORD,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(204);
    expect(await challengesOf('deletion_challenges', actor.id)).toEqual([
      expect.objectContaining({ consumed_reason: 'replaced' }),
    ]);
  });
});

describe('forgot password (D97, D100)', () => {
  const forgot = (email: string, from = ip()) =>
    post('/auth/password/forgot', { email }, undefined, from);
  const reset = (body: Record<string, unknown>) =>
    post('/auth/password/reset', body);
  /** The token of the newest reset mail to this address. */
  const linkFor = async (email: string) =>
    remember(tokenFrom((await waitForMail(email)).text));

  async function person() {
    const email = remember(`forgot-${randomUUID()}@example.com`);
    return createUser(app, { email });
  }

  it('mails a link; the reset sets the new password, signs out every session, and does not sign in', async () => {
    const user = await person();
    const device = rememberPair(await pairFor(app, user.id));

    const res = await forgot(user.email);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      confirmationRequired: true,
      method: 'magic_link',
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    });
    const mail = await waitForMail(user.email);
    expect(mail.text).toContain('/auth/password/reset#token=');
    const token = remember(tokenFrom(mail.text));

    const done = await reset({ token, newPassword: NEW_PASSWORD });
    expect(done.statusCode).toBe(204);
    expect(done.headers['set-cookie']).toBeUndefined();

    expect((await profile(user.id, device.access)).statusCode).toBe(401);
    expect((await refresh(device.refresh)).statusCode).toBe(401);
    expect((await login(user.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(user.email, NEW_PASSWORD)).statusCode).toBe(204);
    // The link works once.
    expect(
      (await reset({ token, newPassword: `${NEW_PASSWORD}x` })).statusCode,
    ).toBe(400);
    await waitForMailCount(user.email, 2);
  });

  it.each([
    [
      'an unknown email',
      () => Promise.resolve(remember(`nobody-${randomUUID()}@example.com`)),
    ],
    [
      'a blocked user',
      async () =>
        (
          await createUser(app, {
            email: remember(`blocked-${randomUUID()}@example.com`),
            status: 'blocked',
          })
        ).email,
    ],
    [
      'a pending user',
      async () =>
        (
          await createUser(app, {
            email: remember(`pending-${randomUUID()}@example.com`),
            status: 'pending',
          })
        ).email,
    ],
  ])(
    'answers %s with the very same body as a real account, twice in a row, and sends nothing',
    async (_, make) => {
      const email = await make();
      const real = await person();

      const answers = [
        await forgot(email),
        await forgot(email),
        await forgot(real.email),
        await forgot(real.email),
      ];
      for (const res of answers) expect(res.statusCode).toBe(202);
      const bodies = answers.map((res) => res.json<object>());
      for (const body of bodies) expect(body).toEqual(bodies[0]);

      await waitForMail(real.email);
      expect(await hasMail(email)).toBe(false);
    },
  );

  it('a second request within 60 s sends no second mail; after the cooldown it sends a new link and the old one stops working', async () => {
    const user = await person();
    await forgot(user.email);
    const first = await linkFor(user.email);
    await forgot(user.email);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await countMail(user.email)).toBe(1);

    await db.query(
      `UPDATE password_reset_challenges SET last_sent_at = last_sent_at - interval '61 seconds' WHERE user_id = $1`,
      [user.id],
    );
    await forgot(user.email);
    await waitForMailCount(user.email, 2);
    const second = await linkFor(user.email);
    expect(second).not.toBe(first);
    expect(
      (await reset({ token: first, newPassword: NEW_PASSWORD })).statusCode,
    ).toBe(400);
    expect(
      (await reset({ token: second, newPassword: NEW_PASSWORD })).statusCode,
    ).toBe(204);
  });

  it("a stranger's wrong tokens are all 400 invalid_challenge and don't use up the owner's link (D100)", async () => {
    const user = await person();
    await forgot(user.email);
    const token = await linkFor(user.email);
    const [id] = token.split('.');
    for (const guess of [
      `${id}.${'A'.repeat(43)}`,
      `${randomUUID()}.${'B'.repeat(43)}`,
      'not-a-token',
    ]) {
      const res = await reset({ token: guess, newPassword: NEW_PASSWORD });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'invalid_challenge' });
    }
    expect((await reset({ token, newPassword: NEW_PASSWORD })).statusCode).toBe(
      204,
    );
  });

  it('checks the new password against the policy before anything else', async () => {
    const res = await reset({ token: 'x.y', newPassword: 'short1' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'validation_failed' });
  });

  it.each([
    ['a null token', { token: null }],
    ['no token', {}],
    ['a code instead of a link', { email: 'x@example.com', code: '123456' }],
  ])('answers %s with 400 validation_failed, never 500', async (_, body) => {
    const res = await reset({ ...body, newPassword: NEW_PASSWORD });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'validation_failed' });
  });

  it('limits forgot to 10 per IP per hour', async () => {
    const from = ip();
    for (let i = 0; i < 10; i++)
      expect(
        (await forgot(remember(`limit-${randomUUID()}@example.com`), from))
          .statusCode,
      ).toBe(202);
    expect(
      (await forgot(remember(`limit-${randomUUID()}@example.com`), from))
        .statusCode,
    ).toBe(429);
  });

  it('ends a pending login challenge, so the old password can no longer finish a sign-in', async () => {
    const user = await person();
    await db.query(
      `INSERT INTO login_challenges (user_id, method, secret_hash) VALUES ($1, 'otp', decode(repeat('00', 32), 'hex'))`,
      [user.id],
    );
    await forgot(user.email);
    const token = await linkFor(user.email);
    expect((await reset({ token, newPassword: NEW_PASSWORD })).statusCode).toBe(
      204,
    );
    expect(await challengesOf('login_challenges', user.id)).toEqual([
      expect.objectContaining({ consumed_reason: 'replaced' }),
    ]);
  });

  it('a link mailed to the old address dies with a confirmed email change (D100)', async () => {
    const actor = await member();
    await forgot(actor.email);
    const token = await linkFor(actor.email);

    const next = remember(`moved-${randomUUID()}@example.com`);
    const started = await post(
      `/users/${actor.id}/email-change`,
      { newEmail: next, password: PASSWORD },
      actor.cookies,
    );
    expect(started.statusCode).toBe(202);
    const code = remember(codeFrom((await waitForMail(next)).text));
    const confirmed = await post(
      `/users/${actor.id}/email-change/confirm`,
      {
        challengeId: started.json<{ challengeId: string }>().challengeId,
        code,
      },
      actor.cookies,
    );
    expect(confirmed.statusCode).toBe(200);
    for (const cookie of parseSetCookies(
      confirmed.headers['set-cookie'],
    ).values())
      remember(cookie.value);

    expect((await reset({ token, newPassword: NEW_PASSWORD })).statusCode).toBe(
      400,
    );
    expect((await login(next, PASSWORD)).statusCode).toBe(204);
  });

  it('a block ends an open link, so it does not work again after an unblock (D100)', async () => {
    const admin = await actorWithRoles(app, ['admin']);
    remember(admin.cookies.access_token);
    const user = await person();
    await forgot(user.email);
    const token = await linkFor(user.email);

    for (const status of ['blocked', 'active'])
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: `/users/${user.id}`,
            payload: { status },
            cookies: admin.cookies,
            remoteAddress: ip(),
          })
        ).statusCode,
      ).toBe(200);

    expect((await reset({ token, newPassword: NEW_PASSWORD })).statusCode).toBe(
      400,
    );
    expect((await login(user.email, PASSWORD)).statusCode).toBe(204);
  });
});

describe('null variant fields on the other confirm routes (issue #25 review)', () => {
  it.each(['/auth/login/confirm', '/auth/register/confirm'])(
    '%s answers { token: null } with 400, never 500',
    async (url) => {
      const res = await post(url, { token: null });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'validation_failed' });
    },
  );
});

describe('POST /admin/users/:userId/password-reset (D98)', () => {
  const adminReset = (admin: Actor, userId: string) =>
    post(`/admin/users/${userId}/password-reset`, undefined, admin.cookies);

  it('makes the old password useless, signs the user out everywhere and mails them the reset', async () => {
    const admin = await actorWithRoles(app, ['admin']);
    remember(admin.email);
    remember(admin.cookies.access_token);
    const user = await createUser(app, {
      email: remember(`admin-reset-${randomUUID()}@example.com`),
    });
    const device = rememberPair(await pairFor(app, user.id));

    const res = await adminReset(admin, user.id);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ emailSent: true });

    expect((await profile(user.id, device.access)).statusCode).toBe(401);
    expect((await login(user.email, PASSWORD)).statusCode).toBe(401);
    // Finished from the mail alone: nothing read from the database.
    const token = remember(tokenFrom((await waitForMail(user.email)).text));
    expect(
      (
        await post('/auth/password/reset', {
          token,
          newPassword: NEW_PASSWORD,
        })
      ).statusCode,
    ).toBe(204);
    expect((await login(user.email, NEW_PASSWORD)).statusCode).toBe(204);
  });

  it('needs users update_any: a plain user gets 403 and nothing changes', async () => {
    const actor = await member();
    const user = await createUser(app, {
      email: remember(`admin-reset-${randomUUID()}@example.com`),
    });
    expect((await adminReset(actor, user.id)).statusCode).toBe(403);
    expect((await login(user.email, PASSWORD)).statusCode).toBe(204);
  });

  it('answers 404 for a missing user and 409 for one that is not active', async () => {
    const admin = await actorWithRoles(app, ['admin']);
    remember(admin.cookies.access_token);
    expect((await adminReset(admin, randomUUID())).statusCode).toBe(404);
    const blocked = await createUser(app, {
      email: remember(`admin-reset-${randomUUID()}@example.com`),
      status: 'blocked',
    });
    expect((await adminReset(admin, blocked.id)).statusCode).toBe(409);
  });
});
