import { Logger } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';
import type { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import type { PasswordHasher } from './password-hasher';
import { StepUpAuth, stepUpPassword } from './step-up';

/** Issue #27 (D84): the current password before an email change or a deletion challenge. */
const USER = '3f2b8f0e-6a1d-4c8e-9a51-0d7f6b2c1e44';
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

function setup(
  options: {
    rows?: unknown[] | Error;
    matches?: boolean;
    allowed?: boolean;
  } = {},
) {
  const rows = options.rows ?? [{ password_hash: HASH }];
  const query = jest.fn(() =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
  );
  const hasher = {
    verify: jest.fn().mockResolvedValue(options.matches ?? true),
  };
  const limiter = {
    consume: jest
      .fn()
      .mockResolvedValue(
        options.allowed === false
          ? { allowed: false, retryAfterSeconds: 42 }
          : { allowed: true, retryAfterSeconds: 0 },
      ),
    release: jest.fn().mockResolvedValue(undefined),
  };
  const stepUp = new StepUpAuth(
    { query } as unknown as DataSource,
    hasher as unknown as PasswordHasher,
    limiter as unknown as RateLimiter,
  );
  return { stepUp, query, hasher, limiter };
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

let log: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

describe('stepUpPassword()', () => {
  it('keeps a password exactly as sent, spaces included', () => {
    expect(stepUpPassword('  pass word 1 ')).toBe('  pass word 1 ');
  });

  it.each<[string, unknown]>([
    ['a missing value', undefined],
    ['a number', 12345678],
    ['an empty string', ''],
    ['more than 128 code points', 'a'.repeat(129)],
  ])('refuses %s with 400 bad_request', (_name, value) => {
    let code: string | undefined;
    try {
      stepUpPassword(value);
    } catch (error) {
      code = error instanceof AppException ? error.code : 'other';
    }
    expect(code).toBe('bad_request');
  });

  it('counts code points, not UTF-16 units', () => {
    expect(stepUpPassword('😀'.repeat(128))).toHaveLength(256);
  });
});

describe('StepUpAuth.verify()', () => {
  it('reserves a failure slot before the hash, releases it on success and returns the hash', async () => {
    const s = setup();

    expect(
      await s.stepUp.verify(USER, 'secret 1', 'UsersUpdate.emailChange'),
    ).toBe(HASH);
    expect(s.limiter.consume).toHaveBeenCalledWith('reauth_failures', [USER]);
    expect(s.limiter.consume.mock.invocationCallOrder[0]).toBeLessThan(
      s.hasher.verify.mock.invocationCallOrder[0],
    );
    expect(s.hasher.verify).toHaveBeenCalledWith(HASH, 'secret 1');
    expect(s.limiter.release).toHaveBeenCalledWith('reauth_failures', [USER]);
    expect((log.mock.calls as unknown[][])[0][0]).toMatchObject({
      event: 'step_up',
      result: 'success',
      userId: USER,
    });
  });

  it('answers a wrong password with 403 reauthentication_failed and keeps the slot', async () => {
    const s = setup({ matches: false });

    expect(
      await codeOf(() =>
        s.stepUp.verify(USER, 'wrong 1', 'UsersUpdate.emailChange'),
      ),
    ).toBe('reauthentication_failed');
    expect(s.limiter.release).not.toHaveBeenCalled();
    expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
      event: 'step_up',
      result: 'failure',
    });
  });

  it('treats a user without a hash as a wrong password', async () => {
    const s = setup({ rows: [{ password_hash: null }] });

    expect(await codeOf(() => s.stepUp.verify(USER, 'x', 'op'))).toBe(
      'reauthentication_failed',
    );
    expect(s.hasher.verify).not.toHaveBeenCalled();
  });

  it('answers 429 with retryAfterSeconds once the limit is used up, without hashing', async () => {
    const s = setup({ allowed: false });

    await expect(s.stepUp.verify(USER, 'secret 1', 'op')).rejects.toMatchObject(
      {
        code: 'too_many_requests',
        extras: { retryAfterSeconds: 42 },
      },
    );
    expect(s.query).not.toHaveBeenCalled();
    expect(s.hasher.verify).not.toHaveBeenCalled();
  });

  it('gives the slot back when the check could not be decided', async () => {
    const down = new Error('database down');
    const s = setup({ rows: down });

    await expect(s.stepUp.verify(USER, 'secret 1', 'op')).rejects.toBe(down);
    expect(s.limiter.release).toHaveBeenCalledWith('reauth_failures', [USER]);
  });

  it('releases exactly once, and a failed release does not fail a right password', async () => {
    const s = setup();
    s.limiter.release.mockRejectedValueOnce(new Error('database blip'));

    await expect(s.stepUp.verify(USER, 'secret 1', 'op')).resolves.toBe(HASH);
    expect(s.limiter.release).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls as unknown[][])[0][0]).toMatchObject({
      event: 'step_up',
      result: 'release_failed',
    });
  });

  it('logs no user id for deletion operations (spec 1.6 §1.5)', async () => {
    const s = setup({ matches: false });

    await codeOf(() => s.stepUp.verify(USER, 'x', 'UsersDeletion.challenge'));
    expect((warn.mock.calls as unknown[][])[0][0]).not.toHaveProperty('userId');
    expect(JSON.stringify(warn.mock.calls)).not.toContain(USER);
  });
});

describe('StepUpAuth.assertCurrent()', () => {
  const manager = (rows: unknown[]) => {
    const query = jest.fn().mockResolvedValue(rows);
    return { manager: { query } as unknown as EntityManager, query };
  };

  it('passes while the locked row still holds the verified hash', async () => {
    const s = setup();
    const m = manager([{ ok: 1 }]);

    await expect(s.stepUp.assertCurrent(m.manager, USER, HASH)).resolves.toBe(
      undefined,
    );
    expect(m.query).toHaveBeenCalledWith(expect.any(String), [USER, HASH]);
  });

  it('refuses with 403 when the password changed since it was checked', async () => {
    const s = setup();

    expect(
      await codeOf(() =>
        s.stepUp.assertCurrent(manager([]).manager, USER, HASH),
      ),
    ).toBe('reauthentication_failed');
  });
});
