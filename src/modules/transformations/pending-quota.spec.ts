import type { DataSource } from 'typeorm';

import type { ConfigService } from '@/core/config/config.service';

import { PendingQuota } from './pending-quota';

const USER = '11111111-1111-4111-8111-111111111111';

function setup(mine: string | number, total: string | number) {
  const query = jest.fn((sql: string) =>
    Promise.resolve(sql.startsWith('SET LOCAL') ? [] : [{ mine, total }]),
  );
  const transaction = jest.fn(
    (work: (manager: { query: typeof query }) => Promise<unknown>) =>
      work({ query }),
  );
  const config = {
    get: (key: string) =>
      ({
        TRANSFORMATION_PENDING_MAX_BYTES_PER_USER: 100,
        TRANSFORMATION_PENDING_MAX_BYTES: 1000,
      })[key],
  };
  const quota = new PendingQuota(
    { transaction } as unknown as DataSource,
    config as unknown as ConfigService,
  );
  return { quota, query };
}

describe('PendingQuota (issue #24, D105)', () => {
  it("sums only pending copies, the user's and everyone's, in one query under a 2 s timeout", async () => {
    const s = setup('0', '0');
    await s.quota.allows(USER, 10);
    expect(s.query.mock.calls[0][0]).toBe(`SET LOCAL statement_timeout = '2s'`);
    const [sql, params] = s.query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain("storage_status = 'pending'");
    expect(sql).toContain('output_size');
    expect(params).toEqual([USER]);
  });

  it('allows a copy up to exactly the per-user limit', async () => {
    expect(await setup('60', '60').quota.allows(USER, 40)).toBe(true);
    expect(await setup('60', '60').quota.allows(USER, 41)).toBe(false);
  });

  it('allows a copy up to exactly the total limit, whoever owns the rest', async () => {
    expect(await setup(0, 950).quota.allows(USER, 50)).toBe(true);
    expect(await setup(0, 950).quota.allows(USER, 51)).toBe(false);
  });

  it('reads bigint sums that arrive as strings', async () => {
    expect(await setup('100', '100').quota.allows(USER, 1)).toBe(false);
  });

  it('lets a database failure through for the caller to decide', async () => {
    const s = setup(0, 0);
    s.query.mockImplementation((sql: string) =>
      sql.startsWith('SET LOCAL')
        ? Promise.resolve([])
        : Promise.reject(new Error('db down')),
    );
    await expect(s.quota.allows(USER, 1)).rejects.toThrow('db down');
  });
});
