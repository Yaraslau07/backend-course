import type { DataSource } from 'typeorm';

import type { UserDataErasers } from '@/modules/erasure/user-data-erasers';

import { AuthSessionsEraser } from './auth-sessions-eraser';

const USER = '11111111-1111-4111-8111-111111111111';

function setup() {
  const query = jest.fn().mockResolvedValue([]);
  const erasers = { register: jest.fn() };
  const eraser = new AuthSessionsEraser(
    { query } as unknown as DataSource,
    erasers as unknown as UserDataErasers,
  );
  return { eraser, erasers, query };
}

describe('AuthSessionsEraser (issue #26, D94)', () => {
  it('registers itself as the "sessions" owner', () => {
    const { eraser, erasers } = setup();
    eraser.onModuleInit();
    expect(erasers.register).toHaveBeenCalledWith(eraser);
    expect(eraser.owner).toBe('sessions');
  });

  it("deletes the user's session rows in one statement, only for an account being deleted", async () => {
    const { eraser, query } = setup();
    expect(await eraser.eraseUserData(USER)).toEqual({ result: 'succeeded' });

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('DELETE FROM auth_sessions');
    expect(sql).toContain("status IN ('deleting', 'deleted')");
    expect(sql).not.toContain('FOR UPDATE');
    expect(params).toEqual([USER]);
  });

  it('lets a database error reach the registry, which retries the job', async () => {
    const { eraser, query } = setup();
    query.mockRejectedValueOnce(new Error('connection lost'));
    await expect(eraser.eraseUserData(USER)).rejects.toThrow();
  });
});
