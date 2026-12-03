import type { EntityManager } from 'typeorm';

import type { ChallengeEngine } from '@/modules/challenges/challenge-engine.service';

import { ENDED_BY_PASSWORD_CHANGE, PasswordWriter } from './password-writer';

const USER = '11111111-1111-4111-8111-111111111111';

function setup() {
  const query = jest.fn().mockResolvedValue([[{ session_version: 8 }], 1]);
  const challenges = { consumeOutstanding: jest.fn().mockResolvedValue(1) };
  const writer = new PasswordWriter(challenges as unknown as ChallengeEngine);
  return {
    writer,
    query,
    challenges,
    manager: { query } as unknown as EntityManager,
  };
}

describe('PasswordWriter.replace (issue #25, D96)', () => {
  it('writes the hash and bumps the session version in one statement, returning the new version', async () => {
    const s = setup();
    expect(await s.writer.replace(s.manager, USER, '$argon2id$new')).toBe(8);

    const [sql, params] = s.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/UPDATE users\s+SET password_hash = \$2/);
    expect(sql).toContain('session_version = session_version + 1');
    expect(sql).toContain('updated_at = clock_timestamp()');
    expect(sql).toContain('RETURNING session_version');
    expect(params).toEqual([USER, '$argon2id$new']);
  });

  it('ends every outstanding login, email-change, deletion and reset challenge as replaced', async () => {
    const s = setup();
    await s.writer.replace(s.manager, USER, '$argon2id$new');

    expect(ENDED_BY_PASSWORD_CHANGE).toEqual([
      'login',
      'email_change',
      'deletion',
      'password_reset',
    ]);
    for (const scenario of ENDED_BY_PASSWORD_CHANGE)
      expect(s.challenges.consumeOutstanding).toHaveBeenCalledWith(
        s.manager,
        scenario,
        USER,
        'replaced',
      );
    // After the user row is written: the caller already holds its lock (user → challenge).
    expect(s.query.mock.invocationCallOrder[0]).toBeLessThan(
      s.challenges.consumeOutstanding.mock.invocationCallOrder[0],
    );
  });

  it('fails loudly if the user row is gone: the caller locked it, so that is a bug', async () => {
    const s = setup();
    s.query.mockResolvedValueOnce([[], 0]);
    await expect(
      s.writer.replace(s.manager, USER, '$argon2id$new'),
    ).rejects.toThrow();
    expect(s.challenges.consumeOutstanding).not.toHaveBeenCalled();
  });
});
