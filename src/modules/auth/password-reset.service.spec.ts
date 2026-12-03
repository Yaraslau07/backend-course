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
const BODY_KEYS = [
  'challengeId',
  'confirmationRequired',
  'expiresInSeconds',
  'method',
  'resendAfterSeconds',
];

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
  it('issues a challenge for an active user, counts the mail and sends it', async () => {
    const s = setup();
    const body = await s.service.forgot(EMAIL);

    expect(Object.keys(body).sort()).toEqual(BODY_KEYS);
    expect(body).toMatchObject({
      challengeId: CHALLENGE,
      method: 'otp',
      confirmationRequired: true,
    });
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

  it.each([
    ['an unknown email', null],
    ['a blocked user', { id: USER, email: EMAIL, status: 'blocked' }],
    ['a pending user', { id: USER, email: EMAIL, status: 'pending' }],
  ])(
    'answers %s with the same body and a fresh decoy id, touching nothing',
    async (_, user) => {
      const s = setup({ user });
      const first = await s.service.forgot(EMAIL);
      const second = await s.service.forgot(EMAIL);

      expect(Object.keys(first).sort()).toEqual(BODY_KEYS);
      expect(first.challengeId).toMatch(/^[0-9a-f-]{36}$/);
      expect(first.challengeId).not.toBe(second.challengeId);
      expect(first.challengeId).not.toBe(CHALLENGE);
      expect(s.limiter.consume).not.toHaveBeenCalled();
      expect(s.challenges.issue).not.toHaveBeenCalled();
      await flush();
      expect(s.challenges.deliver).not.toHaveBeenCalled();
    },
  );

  it('within 60 s of the last mail, answers with the outstanding challenge and sends nothing', async () => {
    const s = setup({
      latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 12 },
    });
    expect(await s.service.forgot(EMAIL)).toMatchObject({
      challengeId: CHALLENGE,
    });
    expect(s.challenges.issue).not.toHaveBeenCalled();
    expect(s.limiter.consume).not.toHaveBeenCalled();
    await flush();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });

  it('over the mail budget, still answers 202 (a 429 only for real accounts would reveal them)', async () => {
    const s = setup({ budget: false });
    const body = await s.service.forgot(EMAIL);
    expect(Object.keys(body).sort()).toEqual(BODY_KEYS);
    expect(s.challenges.issue).not.toHaveBeenCalled();
    await flush();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });

  it('answers without waiting for the mail, and a lost mail is logged without the address', async () => {
    const s = setup();
    let fail!: (error: Error) => void;
    s.challenges.deliver.mockReturnValue(
      new Promise((_, reject) => (fail = reject)),
    );
    await expect(s.service.forgot(EMAIL)).resolves.toBeDefined();

    fail(new AppException('service_unavailable'));
    await flush();
    const entry = (warn.mock.calls as unknown[][]).find(
      ([fields]) =>
        (fields as { event?: string }).event === 'password_reset_mail',
    )?.[0];
    expect(entry).toMatchObject({ result: 'unavailable' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(EMAIL);
  });
});

describe('PasswordResetService.resend (D97)', () => {
  it('answers an unknown id with 202 and the same id, without a transaction', async () => {
    const s = setup({ owner: null });
    expect(await s.service.resend(CHALLENGE)).toMatchObject({
      challengeId: CHALLENGE,
    });
    expect(s.transaction).not.toHaveBeenCalled();
    await flush();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });

  it('resends an outstanding challenge after the cooldown, counting the mail', async () => {
    const s = setup({
      latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 61 },
    });
    expect(await s.service.resend(CHALLENGE)).toMatchObject({
      challengeId: CHALLENGE,
    });
    expect(s.limiter.consume).toHaveBeenCalledWith(
      'password_reset_emails',
      [USER],
      s.manager,
    );
    expect(s.challenges.resend).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { challengeId: CHALLENGE, userId: USER, userEligible: true },
    );
    await flush();
    expect(s.challenges.deliver).toHaveBeenCalledWith(EMAIL, ISSUED);
  });

  it.each<[string, Options]>([
    [
      'within the cooldown',
      { latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 5 } },
    ],
    [
      'for a challenge that is no longer the latest',
      { latest: { id: ADMIN, method: 'otp', outstanding: true, age: 90 } },
    ],
    [
      'for a used challenge',
      { latest: { id: CHALLENGE, method: 'otp', outstanding: false, age: 90 } },
    ],
    [
      'for a user who is no longer active',
      {
        user: { id: USER, email: EMAIL, status: 'blocked' },
        latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 90 },
      },
    ],
    [
      'over the mail budget',
      {
        budget: false,
        latest: { id: CHALLENGE, method: 'otp', outstanding: true, age: 90 },
      },
    ],
  ])('sends nothing %s, and still answers 202', async (_, options) => {
    const s = setup(options);
    expect(Object.keys(await s.service.resend(CHALLENGE)).sort()).toEqual(
      BODY_KEYS,
    );
    expect(s.challenges.resend).not.toHaveBeenCalled();
    await flush();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });
});

describe('PasswordResetService.reset (D97)', () => {
  const OTP = { challengeId: CHALLENGE, code: '123456' };

  it('sets the new password through the writer, after a confirmed and claimed challenge, then tells the owner', async () => {
    const s = setup();
    await expect(s.service.reset(OTP, 'new password 2')).resolves.toBe(
      undefined,
    );

    expect(s.hasher.hash).toHaveBeenCalledWith('new password 2');
    expect(s.challenges.confirm).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { ...OTP, userId: USER, userEligible: true },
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

  it('hashes before looking anything up, so an unknown challenge takes as long as a real one', async () => {
    const s = setup({ owner: null });
    expect(await codeOf(() => s.service.reset(OTP, 'new password 2'))).toBe(
      'invalid_challenge',
    );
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
      const s = setup({ confirm: { ok: false, error } });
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
    const s = setup({ claim: false });
    expect(await codeOf(() => s.service.reset(OTP, 'new password 2'))).toBe(
      'invalid_challenge',
    );
    expect(s.writer.replace).not.toHaveBeenCalled();
  });

  it('lets only an active user confirm', async () => {
    const s = setup({ user: { id: USER, email: EMAIL, status: 'blocked' } });
    await codeOf(() => s.service.reset({ token: 'x.y' }, 'new password 2'));
    expect(s.challenges.confirm).toHaveBeenCalledWith(
      s.manager,
      'password_reset',
      { token: 'x.y', userId: USER, userEligible: false },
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
