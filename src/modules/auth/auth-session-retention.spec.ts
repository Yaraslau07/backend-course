import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';

import {
  AuthSessionRetention,
  SESSION_RETENTION_DAYS,
} from './auth-session-retention';

/** Issue #26 (D90): revoked and expired session rows are deleted after a while, in batches. */
function setup(batches: number[], env = 'production') {
  const query = jest.fn();
  for (const count of batches) query.mockResolvedValueOnce([[], count]);
  query.mockResolvedValue([[], 0]);
  const retention = new AuthSessionRetention(
    { query } as unknown as DataSource,
    { get: () => env } as unknown as ConfigService,
  );
  return { retention, query };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation();
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('AuthSessionRetention', () => {
  it(`deletes rows revoked or expired more than ${SESSION_RETENTION_DAYS} days ago, batch by batch`, async () => {
    const { retention, query } = setup([500, 500, 12]);

    expect(await retention.run()).toBe(1012);
    expect(query).toHaveBeenCalledTimes(3);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('revoked_at <');
    expect(sql).toContain('expires_at <');
    expect(sql).toContain('LIMIT');
    expect(params).toEqual([SESSION_RETENTION_DAYS, 500]);
  });

  it('stops after a bounded number of batches per sweep', async () => {
    const { retention, query } = setup(Array<number>(30).fill(500));

    await retention.run();
    expect(query).toHaveBeenCalledTimes(20);
  });

  it('never overlaps itself', async () => {
    const { retention, query } = setup([]);
    let release: (value: [unknown[], number]) => void = () => undefined;
    query.mockReturnValueOnce(
      new Promise<[unknown[], number]>((resolve) => (release = resolve)),
    );

    const first = retention.run();
    expect(await retention.run()).toBe(0);
    release([[], 0]);
    expect(await first).toBe(0);
  });

  it('does not start a timer in tests, and does in a real environment', () => {
    jest.useFakeTimers();
    const test = setup([], 'test');
    test.retention.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);

    const live = setup([], 'production');
    live.retention.onModuleInit();
    expect(jest.getTimerCount()).toBe(1);
    live.retention.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });
});
