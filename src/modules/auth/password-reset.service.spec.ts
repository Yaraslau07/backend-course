import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';
import type { MailService } from '@/core/mail/mail.service';
import type { RateLimiter } from '@/core/rate-limit/rate-limiter.service';
import {
  type ChallengeEngine,
  ChallengeRejected,
} from '@/modules/challenges/challenge-engine.service';

import type { PasswordHasher } from './password-hasher';
import { PasswordResetService } from './password-reset.service';
import type { PasswordWriter } from './password-writer';

const USER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const CHALLENGE = '33333333-3333-4333-8333-333333333333';
const EMAIL = 'reset-user@example.com';
const HASH = '$argon2id$new';
const ISSUED = {
  scenario: 'password_reset',
  id: CHALLENGE,
  method: 'otp',
  secret: '123456',
};

interface Options {
  user?: { id: string; email: string; status: string } | null;
  latest?: {
    id: string;
    method: string;
    outstanding: boolean;
    age: number;
  } | null;
  budget?: boolean;
  owner?: string | null;
  confirm?: unknown;
  claim?: boolean;
}

function setup(options: Options = {}) {
  const user =
    options.user === undefined
      ? { id: USER, email: EMAIL, status: 'active' }
      : options.user;
  const query = jest.fn((sql: string) =>
    Promise.resolve(sql.includes('FROM users') && user ? [user] : []),
  );
  const manager = { query } as unknown as EntityManager;
  const transaction = jest.fn((work: (m: EntityManager) => Promise<unknown>) =>
    work(manager),
  );
  const db = { transaction, manager, query } as unknown as DataSource;
  const config = {
    get: (key: string) => ({ PASSWORD_RESET_METHOD: 'otp' })[key],
  } as unknown as ConfigService;
  const hasher = { hash: jest.fn().mockResolvedValue(HASH) };
  const challenges = {
    latest: jest.fn().mockResolvedValue(options.latest ?? null),
    issue: jest.fn().mockResolvedValue({ ok: true, value: ISSUED }),
    resend: jest.fn().mockResolvedValue({ ok: true, value: ISSUED }),
    findUserId: jest
      .fn()
      .mockResolvedValue(options.owner === undefined ? USER : options.owner),
    confirm: jest.fn().mockResolvedValue(
      options.confirm ?? {
        ok: true,
        value: { id: CHALLENGE, userId: USER, method: 'otp', attempts: 0 },
      },
    ),
    claim: jest.fn().mockResolvedValue(options.claim ?? true),
    deliver: jest.fn().mockResolvedValue(undefined),
  };
  const limiter = {
    consume: jest.fn().mockResolvedValue({
      allowed: options.budget ?? true,
      retryAfterSeconds: 0,
    }),
  };
  const mail = { sendNotice: jest.fn().mockResolvedValue(undefined) };
  const writer = { replace: jest.fn().mockResolvedValue(4) };
  const service = new PasswordResetService(
    db,
    config,
    hasher as unknown as PasswordHasher,
    challenges as unknown as ChallengeEngine,
    limiter as unknown as RateLimiter,
    mail as unknown as MailService,
    writer as unknown as PasswordWriter,
  );
  return {
    service,
    query,
    manager,
    transaction,
    hasher,
    challenges,
    limiter,
    mail,
    writer,
  };
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  return 'resolved';
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

describe('PasswordResetService.forgot (D97)', () => {
  const OUTSTANDING = {
    id: CHALLENGE,
    method: 'otp',
    outstanding: true,
    age: 90,
  };

  it('answers before any lookup, then issues a challenge for an active user, counts the mail and sends it', async () => {
    const s = setup();
    const body = s.service.forgot(EMAIL);

    expect(body).toEqual({
      confirmationRequired: true,
      method: 'otp',
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    });
    // The answer is built before the database is touched, so its timing reveals nothing.
    expect(s.query).not.toHaveBeenCalled();
    await flush();
    expect(s.query.mock.calls[0][0]).toMatch(
      /FROM users WHERE email = \$1 FOR UPDATE/,
    );
    expect(s.limiter.consume).toHaveBeenCalledWith(
      'password_reset_emails',
      [USER],
      s.manager,
    );
    expect(s.challenges.issue).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { userId: USER, method: 'otp' },
    );
    await flush();
    expect(s.challenges.deliver).toHaveBeenCalledWith(EMAIL, ISSUED);
  });

  it('gives every email the identical body: no challenge id, nothing to compare', () => {
    const real = setup().service.forgot(EMAIL);
    const unknown = setup({ user: null }).service.forgot('nobody@example.com');
    expect(unknown).toEqual(real);
    expect(real).not.toHaveProperty('challengeId');
  });

  it.each<[string, Options]>([
    ['an unknown email', { user: null }],
    ['a blocked user', { user: { id: USER, email: EMAIL, status: 'blocked' } }],
    ['a pending user', { user: { id: USER, email: EMAIL, status: 'pending' } }],
    ['a mail sent less than 60 s ago', { latest: { ...OUTSTANDING, age: 12 } }],
    ['an exhausted mail budget', { budget: false, latest: OUTSTANDING }],
  ])('sends nothing for %s', async (_, options) => {
    const s = setup(options);
    s.service.forgot(EMAIL);
    await flush();
    await flush();
    expect(s.challenges.issue).not.toHaveBeenCalled();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });

  it('after the cooldown, a new request replaces the challenge with a new mail (the resend)', async () => {
    const s = setup({ latest: OUTSTANDING });
    s.service.forgot(EMAIL);
    await flush();
    await flush();
    expect(s.challenges.issue).toHaveBeenCalled();
    expect(s.challenges.deliver).toHaveBeenCalled();
  });

  it('never rejects: a lost mail or a database error is logged by category, without the address', async () => {
    const s = setup();
    s.challenges.deliver.mockRejectedValue(
      new AppException('service_unavailable'),
    );
    s.service.forgot(EMAIL);
    await flush();
    await flush();
    const failing = setup();
    failing.transaction.mockRejectedValue(new Error('connection lost'));
    failing.service.forgot(EMAIL);
    await flush();

    const entries = (warn.mock.calls as unknown[][])
      .map(([fields]) => fields as { event?: string; category?: string })
      .filter((fields) => fields.event === 'password_reset_mail');
    expect(entries.map((e) => e.category)).toEqual([
      'service_unavailable',
      'unknown',
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(EMAIL);
  });
});

describe('PasswordResetService.reset (D97)', () => {
  const OTP = { email: EMAIL, code: '123456' };
  const OUTSTANDING = {
    latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 30 },
  };

  it("finds the user's outstanding challenge by email, then confirms, claims, writes and tells the owner", async () => {
    const s = setup(OUTSTANDING);
    await expect(s.service.reset(OTP, 'new password 2')).resolves.toBe(
      undefined,
    );

    expect(s.hasher.hash).toHaveBeenCalledWith('new password 2');
    expect(s.query.mock.calls[0][0]).toMatch(
      /FROM users WHERE email = \$1 FOR UPDATE/,
    );
    expect(s.challenges.confirm).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      {
        challengeId: CHALLENGE,
        code: '123456',
        userId: USER,
        userEligible: true,
      },
    );
    expect(s.challenges.claim).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      CHALLENGE,
      'confirmed',
    );
    expect(s.writer.replace).toHaveBeenCalledWith(s.manager, USER, HASH);
    expect(s.challenges.claim.mock.invocationCallOrder[0]).toBeLessThan(
      s.writer.replace.mock.invocationCallOrder[0],
    );
    await flush();
    expect(s.mail.sendNotice).toHaveBeenCalledWith(EMAIL, 'password_changed');
  });

  it('confirms a link by its token, locking the owner it names', async () => {
    const s = setup();
    await s.service.reset({ token: 'x.y' }, 'new password 2');
    expect(s.challenges.findUserId).toHaveBeenCalledWith(
      expect.anything(),
      'password_reset',
      { token: 'x.y' },
    );
    expect(s.query.mock.calls[0][0]).toMatch(
      /FROM users WHERE id = \$1 FOR UPDATE/,
    );
    expect(s.challenges.confirm).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { token: 'x.y', userId: USER, userEligible: true },
    );
  });

  it.each<[string, Options]>([
    ['an unknown email', { user: null, ...OUTSTANDING }],
    ['no outstanding challenge', {}],
    [
      'a used challenge',
      { latest: { id: CHALLENGE, method: 'otp', outstanding: false, age: 30 } },
    ],
  ])(
    'hashes first, then answers %s with 400 invalid_challenge',
    async (_, options) => {
      const s = setup(options);
      expect(await codeOf(() => s.service.reset(OTP, 'new password 2'))).toBe(
        'invalid_challenge',
      );
      expect(s.hasher.hash).toHaveBeenCalled();
      expect(s.challenges.confirm).not.toHaveBeenCalled();
      expect(s.writer.replace).not.toHaveBeenCalled();
    },
  );

  it('answers an unknown token with 400 without a transaction', async () => {
    const s = setup({ owner: null });
    expect(
      await codeOf(() => s.service.reset({ token: 'x.y' }, 'new password 2')),
    ).toBe('invalid_challenge');
    expect(s.hasher.hash).toHaveBeenCalled();
    expect(s.transaction).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a wrong code',
      new ChallengeRejected('invalid_challenge', 'wrong_secret'),
    ],
    ['an expired code', new ChallengeRejected('invalid_challenge', 'expired')],
    [
      'a replaced challenge',
      new ChallengeRejected('challenge_conflict', 'consumed:admin_override'),
    ],
  ])(
    'answers %s with 400 invalid_challenge, committing the counted attempt',
    async (_, error) => {
      const s = setup({ ...OUTSTANDING, confirm: { ok: false, error } });
      expect(await codeOf(() => s.service.reset(OTP, 'new password 2'))).toBe(
        'invalid_challenge',
      );
      // Returned from the transaction, not thrown in it: the attempt commits (D38).
      await expect(s.transaction.mock.results[0].value).resolves.toMatchObject({
        ok: false,
      });
      expect(s.writer.replace).not.toHaveBeenCalled();
    },
  );

  it('answers a lost claim with 400 and changes nothing', async () => {
    const s = setup({ ...OUTSTANDING, claim: false });
    expect(await codeOf(() => s.service.reset(OTP, 'new password 2'))).toBe(
      'invalid_challenge',
    );
    expect(s.writer.replace).not.toHaveBeenCalled();
  });

  it('lets only an active user confirm', async () => {
    const s = setup({
      ...OUTSTANDING,
      user: { id: USER, email: EMAIL, status: 'blocked' },
    });
    await codeOf(() => s.service.reset(OTP, 'new password 2'));
    expect(s.challenges.confirm).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      expect.objectContaining({ userEligible: false }),
    );
  });
});

describe('PasswordResetService.adminReset (D98)', () => {
  it('replaces the password with an unusable one, ends every session, and mails a reset challenge', async () => {
    const s = setup();
    expect(await s.service.adminReset(ADMIN, USER)).toEqual({
      emailSent: true,
    });

    // A hash of a random secret nobody keeps: the old password stops working.
    const [secret] = s.hasher.hash.mock.calls[0] as [string];
    expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(s.query.mock.calls[0][0]).toMatch(
      /FROM users WHERE id = \$1 FOR UPDATE/,
    );
    expect(s.writer.replace).toHaveBeenCalledWith(s.manager, USER, HASH);
    expect(s.challenges.issue).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { userId: USER, method: 'otp' },
    );
    expect(s.writer.replace.mock.invocationCallOrder[0]).toBeLessThan(
      s.challenges.issue.mock.invocationCallOrder[0],
    );
    expect(s.challenges.deliver).toHaveBeenCalledWith(EMAIL, ISSUED);
  });

  it('logs the stored user id, not the path text', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const s = setup();
    await s.service.adminReset(ADMIN, USER.toUpperCase());
    const entry = (log.mock.calls as unknown[][]).find(
      ([fields]) =>
        (fields as { event?: string }).event === 'password_admin_reset',
    )?.[0];
    expect(entry).toMatchObject({ actorUserId: ADMIN, targetUserId: USER });
  });

  it('reports a lost mail instead of failing: the reset is already committed', async () => {
    const s = setup();
    s.challenges.deliver.mockRejectedValue(
      new AppException('service_unavailable'),
    );
    expect(await s.service.adminReset(ADMIN, USER)).toEqual({
      emailSent: false,
    });
  });

  it.each([
    ['a missing user', null, 'not_found'],
    [
      'a blocked user',
      { id: USER, email: EMAIL, status: 'blocked' },
      'conflict',
    ],
    [
      'a deleting user',
      { id: USER, email: EMAIL, status: 'deleting' },
      'conflict',
    ],
  ])('refuses %s and writes nothing', async (_, user, code) => {
    const s = setup({ user });
    expect(await codeOf(() => s.service.adminReset(ADMIN, USER))).toBe(code);
    expect(s.writer.replace).not.toHaveBeenCalled();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });

  it('treats a valid non-UUID id as absent (404) and an invalid one as 400, without casting', async () => {
    const s = setup({ user: null });
    expect(await codeOf(() => s.service.adminReset(ADMIN, 'not-a-uuid'))).toBe(
      'not_found',
    );
    expect((s.query.mock.calls as unknown[][])[0][1]).toEqual([null]);
    expect(await codeOf(() => s.service.adminReset(ADMIN, 'bad id!'))).toBe(
      'bad_request',
    );
  });
});
