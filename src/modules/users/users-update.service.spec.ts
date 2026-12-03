import { DataSource, type EntityManager } from 'typeorm';
import { ConfigService } from '@/core/config/config.service';
import { AppException } from '@/core/errors/app.exception';
import { Ownership } from '@/core/authorization/ownership';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';
import { RbacAuthorizer } from '@/modules/rbac/rbac-authorizer';
import {
  ChallengeEngine,
  ChallengeRejected,
} from '@/modules/challenges/challenge-engine.service';
import { ObjectStorage } from '@/modules/storage/object-storage';
import { MailService, MailUnavailableError } from '@/core/mail/mail.service';
import { Logger } from '@nestjs/common';
import { StepUpAuth } from '@/modules/auth/step-up';
import { TokenService } from '@/modules/auth/tokens/token.service';
import { AuthSessions } from '@/modules/auth/auth-sessions';
import { PasswordHasher } from '@/modules/auth/password-hasher';
import { PasswordWriter } from '@/modules/auth/password-writer';
import { UsersUpdateService } from './users-update.service';
import { PhotoNormalizer } from './photo-normalizer';
import type { ProfileRow } from './safe-profile';

const actor = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const challengeId = '33333333-3333-4333-8333-333333333333';
const row: ProfileRow = {
  id: actor,
  email: 'old@example.com',
  display_name: null,
  photo_key: null,
  status: 'active',
  created_at: new Date(0),
  updated_at: new Date(0),
};
const PASSWORD = 'correct horse 1';
const HASH = '$argon2id$current';
const NEW_PASSWORD = 'new password 2';
const NEW_HASH = '$argon2id$new';
const PAIR = { access: 'a.b.c', refresh: 'd.e.f' };
const SID = '7d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const issued = {
  id: challengeId,
  method: 'otp',
  scenario: 'email_change',
  secret: '123456',
};
function setup() {
  const state = {
    row: { ...row } as ProfileRow | undefined,
    updated: { ...row, email: 'new@example.com', session_version: 1 },
    occupied: false,
    holder: true,
    referenced: false,
  };
  const sql = jest.fn((text: string): Promise<unknown> => {
    if (text.startsWith('SELECT id, email'))
      return Promise.resolve(state.row ? [state.row] : []);
    if (text.trimStart().startsWith('SELECT EXISTS'))
      return Promise.resolve([{ ok: state.holder }]);
    if (text.startsWith('SELECT id FROM users WHERE email'))
      return Promise.resolve(state.occupied ? [{ id: other }] : []);
    if (text.startsWith('SELECT id FROM users WHERE photo_key'))
      return Promise.resolve(state.referenced ? [{ id: actor }] : []);
    if (text.startsWith('SELECT new_email'))
      return Promise.resolve([{ new_email: 'new@example.com' }]);
    if (text.startsWith('UPDATE users') && text.includes('RETURNING'))
      return Promise.resolve([[state.updated], 1]);
    if (text.startsWith('INSERT INTO storage_cleanup_jobs'))
      return Promise.resolve([{ id: 'job-id' }]);
    return Promise.resolve([]);
  });
  const transaction = jest.fn((work: (m: EntityManager) => Promise<unknown>) =>
    work({ query: sql } as unknown as EntityManager),
  );
  const ownership = {
    selfOr: jest.fn().mockResolvedValue('self'),
    assertOwner: jest.fn(),
  };
  const authorizer = { authorize: jest.fn().mockResolvedValue(undefined) };
  const challenges = {
    issue: jest.fn().mockResolvedValue({ ok: true, value: issued }),
    resend: jest.fn().mockResolvedValue({ ok: true, value: issued }),
    confirm: jest.fn().mockResolvedValue({
      ok: true,
      value: { id: challengeId, newEmail: 'new@example.com' },
    }),
    claim: jest.fn().mockResolvedValue(true),
    consumeOutstanding: jest.fn().mockResolvedValue(1),
    deliver: jest.fn().mockResolvedValue(undefined),
    accepted: jest
      .fn()
      .mockReturnValue({ confirmationRequired: true, challengeId }),
  };
  const limiter = { consume: jest.fn().mockResolvedValue({ allowed: true }) };
  const storage = {
    write: jest.fn().mockResolvedValue('stored'),
    delete: jest.fn().mockResolvedValue('deleted'),
  };
  const photos = {
    normalize: jest.fn().mockResolvedValue(Buffer.from('normalized')),
  };
  const stepUp = {
    verify: jest.fn().mockResolvedValue(HASH),
    assertCurrent: jest.fn().mockResolvedValue(undefined),
  };
  const tokens = { issuePair: jest.fn().mockReturnValue(PAIR) };
  const mail = { sendNotice: jest.fn().mockResolvedValue(undefined) };
  const sessions = {
    advance: jest.fn().mockResolvedValue({ id: SID, generation: 5 }),
  };
  const hasher = { hash: jest.fn().mockResolvedValue(NEW_HASH) };
  const passwords = { replace: jest.fn().mockResolvedValue(6) };
  const service = new UsersUpdateService(
    { query: sql, transaction } as unknown as DataSource,
    {
      get: (key: string) =>
        key === 'EMAIL_CHANGE_METHOD' ? 'otp' : 'https://api.example.com',
    } as ConfigService,
    ownership as unknown as Ownership,
    authorizer as unknown as RbacAuthorizer,
    challenges as unknown as ChallengeEngine,
    limiter as unknown as RateLimiter,
    storage as unknown as ObjectStorage,
    photos as unknown as PhotoNormalizer,
    stepUp as unknown as StepUpAuth,
    tokens as unknown as TokenService,
    mail as unknown as MailService,
    sessions as unknown as AuthSessions,
    hasher as unknown as PasswordHasher,
    passwords as unknown as PasswordWriter,
  );
  return {
    service,
    state,
    sql,
    transaction,
    ownership,
    authorizer,
    challenges,
    limiter,
    storage,
    photos,
    stepUp,
    tokens,
    mail,
    sessions,
    hasher,
    passwords,
  };
}
const start = (s: ReturnType<typeof setup>, newEmail = 'new@example.com') =>
  s.service.startEmail(actor, actor, { newEmail, password: PASSWORD });
const confirm = (s: ReturnType<typeof setup>) =>
  s.service.confirmEmail(actor, actor, { challengeId, code: '123456' }, SID);
const file = () =>
  Promise.resolve({ bytes: Buffer.from('encoded'), mime: 'image/png' });
const unique = () =>
  Object.assign(new Error('private database detail'), {
    name: 'QueryFailedError',
    driverError: { code: '23505', constraint: 'uq_users_email' },
  });

describe('transactional profile changes', () => {
  it('returns no-ops without writes and checks admin fields before lookup', async () => {
    const s = setup();
    await s.service.patch(actor, actor, {
      displayName: null,
      status: 'active',
    });
    expect(s.authorizer.authorize).toHaveBeenCalled();
    expect(
      s.sql.mock.calls.some(([sql]) => sql.startsWith('UPDATE users')),
    ).toBe(false);
    s.authorizer.authorize.mockRejectedValue(
      new AppException('permission_denied'),
    );
    s.sql.mockClear();
    await expect(
      s.service.patch(actor, actor, { status: 'blocked' }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(s.sql).not.toHaveBeenCalled();
  });
  it('refuses any email in a PATCH before permissions or lookups (issue #27, D85)', async () => {
    const s = setup();
    await expect(
      s.service.patch(actor, other, { email: 'new@example.com' }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(s.ownership.selfOr).not.toHaveBeenCalled();
    expect(s.authorizer.authorize).not.toHaveBeenCalled();
    expect(s.transaction).not.toHaveBeenCalled();
  });
  it('ends every session on a block by bumping the session version, and only on a block (D87)', async () => {
    const bumps = (s: ReturnType<typeof setup>) =>
      s.sql.mock.calls.some(
        ([text]) =>
          text.startsWith('UPDATE users') &&
          text.includes('session_version = session_version + 1'),
      );
    const blocked = setup();
    await blocked.service.patch(actor, other, { status: 'blocked' });
    expect(bumps(blocked)).toBe(true);
    const unblocked = setup();
    unblocked.state.row!.status = 'blocked';
    await unblocked.service.patch(actor, other, { status: 'active' });
    expect(bumps(unblocked)).toBe(false);
    const renamed = setup();
    await renamed.service.patch(actor, other, { displayName: 'Name' });
    expect(bumps(renamed)).toBe(false);
  });
  it('locks policy before user, checks the last holder, and consumes challenges on a block', async () => {
    const s = setup();
    await s.service.patch(actor, other, {
      displayName: 'Name',
      status: 'blocked',
    });
    expect(s.sql.mock.calls[0][0]).toContain('rbac_policy_state');
    expect(s.sql.mock.calls[1][0]).toContain('FOR UPDATE');
    expect(s.challenges.consumeOutstanding).not.toHaveBeenCalledWith(
      expect.anything(),
      'email_change',
      actor,
      'admin_override',
    );
    // Every open challenge, so none survives an unblock (D100).
    for (const scenario of [
      'login',
      'email_change',
      'deletion',
      'password_reset',
    ])
      expect(s.challenges.consumeOutstanding).toHaveBeenCalledWith(
        expect.anything(),
        scenario,
        actor,
        'user_inactive',
      );
    expect(s.sql).toHaveBeenCalledWith(
      expect.stringContaining('version = version + 1'),
    );
  });
  it('refuses removing the last manager and preserves unexpected failures', async () => {
    const s = setup();
    s.state.holder = false;
    await expect(
      s.service.patch(actor, actor, { status: 'blocked' }),
    ).rejects.toMatchObject({ code: 'last_rbac_manager' });
    const down = setup();
    down.sql.mockRejectedValueOnce(new Error('database down'));
    await expect(
      down.service.patch(actor, actor, { displayName: 'Name' }),
    ).rejects.toThrow('database down');
  });
  it.each(['pending', 'deleting', 'deleted'] as const)(
    'refuses %s without updates',
    async (status) => {
      const s = setup();
      s.state.row!.status = status;
      await expect(
        s.service.patch(actor, actor, { displayName: 'Name' }),
      ).rejects.toMatchObject({ code: 'conflict' });
    },
  );
  it('returns 404 for absent targets', async () => {
    const s = setup();
    s.state.row = undefined;
    await expect(
      s.service.patch(actor, 'absent', { displayName: 'Name' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('email challenge transactions', () => {
  it('issues and resends after committing, consumes quota on the same manager', async () => {
    const s = setup();
    expect(await start(s)).toEqual({ confirmationRequired: true, challengeId });
    expect(s.challenges.deliver.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.transaction.mock.invocationCallOrder[0],
    );
    expect(s.limiter.consume).toHaveBeenCalledWith(
      'email_change_emails',
      [actor],
      expect.objectContaining({ query: s.sql }),
    );
    await s.service.resendEmail(actor, actor, { challengeId });
    expect(s.challenges.deliver).toHaveBeenLastCalledWith(
      'new@example.com',
      issued,
    );
  });
  it('rejects occupied/current emails and enforces hourly quota', async () => {
    const s = setup();
    await expect(start(s, row.email)).rejects.toMatchObject({
      code: 'conflict',
    });
    s.state.occupied = true;
    await expect(start(s)).rejects.toMatchObject({ code: 'email_taken' });
    s.state.occupied = false;
    s.limiter.consume.mockResolvedValue({
      allowed: false,
      retryAfterSeconds: 123,
    });
    await expect(start(s)).rejects.toMatchObject({
      code: 'too_many_requests',
      extras: { retryAfterSeconds: 123 },
    });
    expect(s.challenges.deliver).not.toHaveBeenCalled();
  });
  it('commits refusal outcomes, never mails them, and keeps committed challenges on SMTP failure', async () => {
    const s = setup();
    const error = new ChallengeRejected('resend_cooldown', 'cooldown');
    s.challenges.issue.mockResolvedValue({ ok: false, error });
    await expect(start(s)).rejects.toBe(error);
    s.challenges.resend.mockResolvedValue({ ok: false, error });
    await expect(
      s.service.resendEmail(actor, actor, { challengeId }),
    ).rejects.toBe(error);
    expect(s.challenges.deliver).not.toHaveBeenCalled();
    const smtp = setup();
    smtp.challenges.deliver.mockRejectedValue(
      new AppException('service_unavailable', { confirmationRequired: true }),
    );
    await expect(start(smtp)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    expect(smtp.limiter.consume).toHaveBeenCalled();
  });
  it.each(['start', 'resend', 'confirm'])(
    'consumes the outstanding challenge if the user becomes inactive during %s',
    async (flow) => {
      const s = setup();
      s.state.row!.status = 'blocked';
      const result =
        flow === 'start'
          ? start(s)
          : flow === 'resend'
            ? s.service.resendEmail(actor, actor, { challengeId })
            : confirm(s);
      await expect(result).rejects.toMatchObject({ code: 'invalid_session' });
      expect(s.challenges.consumeOutstanding).toHaveBeenCalledWith(
        expect.anything(),
        'email_change',
        actor,
        'user_inactive',
      );
    },
  );
  it('claims before update, keeps wrong-attempt outcomes, and rolls unique conflicts back to the savepoint', async () => {
    const s = setup();
    await confirm(s);
    expect(s.challenges.claim).toHaveBeenCalledWith(
      expect.anything(),
      'email_change',
      challengeId,
      'confirmed',
    );
    const wrong = setup();
    wrong.challenges.confirm.mockResolvedValue({
      ok: false,
      error: new ChallengeRejected('invalid_challenge', 'wrong_secret'),
    });
    await expect(confirm(wrong)).rejects.toMatchObject({
      code: 'invalid_challenge',
    });
    expect(wrong.challenges.claim).not.toHaveBeenCalled();
    const collision = setup();
    const original = collision.sql.getMockImplementation()!;
    collision.sql.mockImplementation((text) =>
      text.startsWith('UPDATE users')
        ? Promise.reject(unique())
        : original(text),
    );
    await expect(confirm(collision)).rejects.toMatchObject({
      code: 'email_taken',
    });
    expect(collision.sql).toHaveBeenCalledWith(
      'ROLLBACK TO SAVEPOINT email_update',
    );
    expect(collision.challenges.claim).toHaveBeenLastCalledWith(
      expect.anything(),
      'email_change',
      challengeId,
      'email_conflict',
    );
  });
  it('rolls back on lost claims or unexpected update failure', async () => {
    const s = setup();
    s.challenges.claim.mockResolvedValue(false);
    await expect(confirm(s)).rejects.toMatchObject({
      code: 'invalid_challenge',
    });
    const down = setup();
    down.sql.mockRejectedValueOnce(new Error('database down'));
    await expect(confirm(down)).rejects.toThrow('database down');
  });
});

describe('step-up and notices for email change (issue #27)', () => {
  it('checks the current password before the transaction, then re-checks it under the user lock', async () => {
    const s = setup();
    await start(s);
    expect(s.stepUp.verify).toHaveBeenCalledWith(
      actor,
      PASSWORD,
      'UsersUpdate.emailChange',
    );
    expect(s.stepUp.verify.mock.invocationCallOrder[0]).toBeLessThan(
      s.transaction.mock.invocationCallOrder[0],
    );
    expect(s.stepUp.assertCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ query: s.sql }),
      actor,
      HASH,
    );
  });
  it('opens no transaction, uses no quota and sends nothing after a wrong password', async () => {
    const s = setup();
    s.stepUp.verify.mockRejectedValue(
      new AppException('reauthentication_failed'),
    );
    await expect(start(s)).rejects.toMatchObject({
      code: 'reauthentication_failed',
    });
    expect(s.transaction).not.toHaveBeenCalled();
    expect(s.limiter.consume).not.toHaveBeenCalled();
    expect(s.challenges.deliver).not.toHaveBeenCalled();
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
  });
  it('checks ownership and the body before the password', async () => {
    const s = setup();
    s.ownership.assertOwner.mockImplementation(() => {
      throw new AppException('ownership_denied');
    });
    await expect(start(s)).rejects.toMatchObject({ code: 'ownership_denied' });
    const bad = setup();
    await expect(
      bad.service.startEmail(actor, actor, { newEmail: 'new@example.com' }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(s.stepUp.verify).not.toHaveBeenCalled();
    expect(bad.stepUp.verify).not.toHaveBeenCalled();
  });
  it('warns the current address once the challenge is committed, best effort', async () => {
    const s = setup();
    await start(s);
    expect(s.mail.sendNotice).toHaveBeenCalledWith(
      row.email,
      'email_change_requested',
    );
    expect(s.mail.sendNotice.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.transaction.mock.invocationCallOrder[0],
    );
    // A kept challenge can be resent and confirmed later, so the owner is warned even then (D87).
    const down = setup();
    down.challenges.deliver.mockRejectedValue(
      new AppException('service_unavailable'),
    );
    await expect(start(down)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    expect(down.mail.sendNotice).toHaveBeenCalledWith(
      row.email,
      'email_change_requested',
    );
    const refused = setup();
    refused.challenges.issue.mockResolvedValue({
      ok: false,
      error: new ChallengeRejected('resend_cooldown', 'cooldown'),
    });
    await expect(start(refused)).rejects.toMatchObject({
      code: 'resend_cooldown',
    });
    expect(refused.mail.sendNotice).not.toHaveBeenCalled();
    const smtp = setup();
    smtp.mail.sendNotice.mockRejectedValue(
      new AppException('service_unavailable'),
    );
    await expect(start(smtp)).resolves.toEqual({
      confirmationRequired: true,
      challengeId,
    });
  });
  it('resends without a password and without a second warning', async () => {
    const s = setup();
    await s.service.resendEmail(actor, actor, { challengeId });
    expect(s.stepUp.verify).not.toHaveBeenCalled();
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
  });
  it('bumps the session version, signs a pair with it before commit, and notifies the old address', async () => {
    const s = setup();
    const result = await confirm(s);
    expect(result.profile.email).toBe('new@example.com');
    expect(result.pair).toBe(PAIR);
    const update = s.sql.mock.calls.find(([text]) =>
      text.startsWith('UPDATE users SET email'),
    )!;
    expect(update[0]).toContain('session_version = session_version + 1');
    expect(update[0]).toContain('session_version');
    // The confirming device keeps its session: one generation on, at the new version (D90).
    expect(s.sessions.advance).toHaveBeenCalledWith(
      expect.objectContaining({ query: s.sql }),
      actor,
      SID,
    );
    expect(s.tokens.issuePair).toHaveBeenCalledWith(actor, 1, {
      id: SID,
      generation: 5,
    });
    expect(s.mail.sendNotice).toHaveBeenCalledWith(row.email, 'email_changed');
    expect(s.mail.sendNotice.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.transaction.mock.invocationCallOrder[0],
    );
  });
  it('ends secrets mailed to the old address: open login, deletion and reset challenges, inside the savepoint (D100)', async () => {
    const s = setup();
    await confirm(s);
    for (const scenario of ['login', 'deletion', 'password_reset'])
      expect(s.challenges.consumeOutstanding).toHaveBeenCalledWith(
        expect.anything(),
        scenario,
        actor,
        'replaced',
      );
    const consumed = s.challenges.consumeOutstanding.mock.invocationCallOrder;
    const released = s.sql.mock.calls.findIndex(
      ([text]) => text === 'RELEASE SAVEPOINT email_update',
    );
    expect(Math.max(...consumed)).toBeLessThan(
      s.sql.mock.invocationCallOrder[released],
    );
  });
  it('answers without waiting for the notice', async () => {
    for (const flow of ['start', 'confirm'] as const) {
      const s = setup();
      s.mail.sendNotice.mockReturnValue(new Promise(() => undefined));
      await expect(
        flow === 'start' ? start(s) : confirm(s),
      ).resolves.toBeDefined();
      expect(s.mail.sendNotice).toHaveBeenCalled();
    }
  });
  it('logs the safe mail failure reason of a lost notice, never the address', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const s = setup();
    s.mail.sendNotice.mockRejectedValue(
      new MailUnavailableError('ECONNECTION'),
    );
    await confirm(s);
    await new Promise((resolve) => setImmediate(resolve));
    const entry = (warn.mock.calls as unknown[][]).find(
      ([fields]) =>
        (fields as { event?: string }).event === 'email_change_notice',
    )?.[0];
    expect(entry).toMatchObject({
      result: 'unavailable',
      reason: 'ECONNECTION',
    });
    expect(JSON.stringify(entry)).not.toContain(row.email);
    warn.mockRestore();
  });
  it('rolls the change back and logs the refusal when the calling session is gone by the time of the confirm (D95)', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const s = setup();
    s.sessions.advance.mockResolvedValue(null);
    await expect(confirm(s)).rejects.toMatchObject({ code: 'invalid_session' });
    expect(s.tokens.issuePair).not.toHaveBeenCalled();
    expect(s.sql).toHaveBeenCalledWith('ROLLBACK TO SAVEPOINT email_update');
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
    const entry = (log.mock.calls as unknown[][]).find(
      ([fields]) =>
        (fields as { event?: string }).event === 'email_change_confirm',
    )?.[0];
    expect(entry).toMatchObject({ result: 'refused', reason: 'session_ended' });
    log.mockRestore();
  });
  it('still answers the change when the notice cannot be sent', async () => {
    const s = setup();
    s.mail.sendNotice.mockRejectedValue(
      new AppException('service_unavailable'),
    );
    await expect(confirm(s)).resolves.toMatchObject({ pair: PAIR });
  });
  it('rolls the change back and sends nothing when signing fails', async () => {
    const s = setup();
    s.tokens.issuePair.mockImplementation(() => {
      throw new AppException('service_unavailable');
    });
    await expect(confirm(s)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    expect(s.sql).not.toHaveBeenCalledWith('RELEASE SAVEPOINT email_update');
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
  });
  it('neither signs nor notifies when the new address was taken meanwhile', async () => {
    const s = setup();
    const original = s.sql.getMockImplementation()!;
    s.sql.mockImplementation((text) =>
      text.startsWith('UPDATE users')
        ? Promise.reject(unique())
        : original(text),
    );
    await expect(confirm(s)).rejects.toMatchObject({ code: 'email_taken' });
    expect(s.tokens.issuePair).not.toHaveBeenCalled();
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
    expect(s.challenges.consumeOutstanding).not.toHaveBeenCalledWith(
      expect.anything(),
      'login',
      actor,
      'replaced',
    );
  });
});

describe('photo atomicity', () => {
  it('writes normalized bytes then replaces a photo and queues the old key', async () => {
    const s = setup();
    s.state.row!.photo_key = 'old-key';
    await s.service.upload(actor, actor, file);
    expect(s.storage.write).toHaveBeenCalledWith(
      expect.stringMatching(/^[0-9a-f]{32}\.webp$/),
      Buffer.from('normalized'),
    );
    expect(s.sql).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO storage_cleanup_jobs'),
      ['old-key', 'photo_replaced'],
    );
    expect(s.storage.delete).not.toHaveBeenCalled();
  });
  it('does not write a file for an absent/invalid target or invalid image', async () => {
    const s = setup();
    s.state.row = undefined;
    await expect(s.service.upload(actor, 'absent', file)).rejects.toMatchObject(
      { code: 'not_found' },
    );
    expect(s.storage.write).not.toHaveBeenCalled();
    const corrupt = setup();
    corrupt.photos.normalize.mockRejectedValue(new AppException('bad_request'));
    await expect(
      corrupt.service.upload(actor, actor, file),
    ).rejects.toMatchObject({ code: 'bad_request' });
    expect(corrupt.transaction).not.toHaveBeenCalled();
  });
  it('does not update on storage failure and compensates after a row-status race', async () => {
    const s = setup();
    s.storage.write.mockResolvedValue('unavailable');
    await expect(s.service.upload(actor, actor, file)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
    expect(
      s.sql.mock.calls.some(([text]) => text.startsWith('UPDATE users')),
    ).toBe(false);
    const race = setup();
    race.storage.write.mockImplementation(() => {
      race.state.row!.status = 'deleting';
      return Promise.resolve('stored');
    });
    await expect(race.service.upload(actor, actor, file)).rejects.toMatchObject(
      { code: 'conflict' },
    );
    expect(race.storage.delete).toHaveBeenCalledTimes(1);
    expect(race.sql).toHaveBeenCalledWith(
      'SELECT id FROM users WHERE id = $1 FOR UPDATE',
      [actor],
    );
  });
  it('keeps an adopted object after an uncertain commit and defers cleanup if DB is unreadable', async () => {
    for (const mode of ['referenced', 'unavailable']) {
      const s = setup();
      s.state.referenced = true;
      s.transaction.mockImplementation(async (work) => {
        await work({ query: s.sql } as unknown as EntityManager);
        if (mode === 'unavailable')
          s.sql.mockRejectedValueOnce(new Error('db unavailable'));
        throw new Error('commit acknowledgement lost');
      });
      await expect(s.service.upload(actor, actor, file)).rejects.toThrow(
        'commit acknowledgement lost',
      );
      expect(s.storage.delete).not.toHaveBeenCalled();
    }
  });
  it('clears a reference and queues deletion, but leaves no-op timestamps untouched', async () => {
    const s = setup();
    await s.service.clearPhoto(actor, actor);
    expect(
      s.sql.mock.calls.some(([text]) => text.startsWith('UPDATE users')),
    ).toBe(false);
    s.state.row!.photo_key = 'old-key';
    await s.service.clearPhoto(actor, actor);
    expect(s.sql).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO storage_cleanup_jobs'),
      ['old-key', 'photo_cleared'],
    );
    expect(s.storage.delete).not.toHaveBeenCalled();
  });
});

describe('changePassword (issue #25, D96)', () => {
  const change = (
    s: ReturnType<typeof setup>,
    body: unknown = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
    target = actor,
  ) => s.service.changePassword(actor, target, body, SID);

  it('checks the owner, the body and the current password, hashes before the transaction, then replaces the password and re-signs this session', async () => {
    const s = setup();
    expect(await change(s)).toBe(PAIR);

    expect(s.ownership.assertOwner).toHaveBeenCalledWith(
      actor,
      actor,
      'UsersUpdate.passwordChange',
    );
    expect(s.stepUp.verify).toHaveBeenCalledWith(
      actor,
      PASSWORD,
      'UsersUpdate.passwordChange',
    );
    expect(s.hasher.hash).toHaveBeenCalledWith(NEW_PASSWORD);
    // No argon2 under a lock (D40): both run before the transaction opens.
    expect(s.hasher.hash.mock.invocationCallOrder[0]).toBeLessThan(
      s.transaction.mock.invocationCallOrder[0],
    );
    const manager: unknown = expect.anything();
    expect(s.stepUp.assertCurrent).toHaveBeenCalledWith(manager, actor, HASH);
    expect(s.passwords.replace).toHaveBeenCalledWith(manager, actor, NEW_HASH);
    expect(s.sessions.advance).toHaveBeenCalledWith(manager, actor, SID);
    expect(s.tokens.issuePair).toHaveBeenCalledWith(actor, 6, {
      id: SID,
      generation: 5,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.mail.sendNotice).toHaveBeenCalledWith(
      row.email,
      'password_changed',
    );
  });

  it("refuses someone else's account before reading the body or the password", async () => {
    const s = setup();
    s.ownership.assertOwner.mockImplementation(() => {
      throw new AppException('forbidden');
    });
    await expect(change(s, {}, other)).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(s.stepUp.verify).not.toHaveBeenCalled();
  });

  it.each([
    ['no body', null],
    ['a missing current password', { newPassword: NEW_PASSWORD }],
    ['a missing new password', { currentPassword: PASSWORD }],
    [
      'a short new password',
      { currentPassword: PASSWORD, newPassword: 'abc1' },
    ],
    [
      'a new password without a letter',
      { currentPassword: PASSWORD, newPassword: '123456789' },
    ],
    [
      'a new password without a digit',
      { currentPassword: PASSWORD, newPassword: 'no digits here' },
    ],
    [
      'an extra field',
      { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, email: 'x' },
    ],
  ])('answers %s with 400 before the password check', async (_, body) => {
    const s = setup();
    await expect(change(s, body)).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(s.stepUp.verify).not.toHaveBeenCalled();
    expect(s.hasher.hash).not.toHaveBeenCalled();
  });

  it('keeps a new password exactly as sent, spaces included (D40)', async () => {
    const s = setup();
    await change(s, { currentPassword: PASSWORD, newPassword: ' spaced 1 ' });
    expect(s.hasher.hash).toHaveBeenCalledWith(' spaced 1 ');
  });

  it('rolls everything back when the calling session ended meanwhile', async () => {
    const s = setup();
    s.sessions.advance.mockResolvedValue(null);
    await expect(change(s)).rejects.toMatchObject({ code: 'invalid_session' });
    expect(s.tokens.issuePair).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.mail.sendNotice).not.toHaveBeenCalled();
  });

  it('refuses an account that is no longer active, writing nothing', async () => {
    const s = setup();
    s.state.row = { ...row, status: 'blocked' };
    await expect(change(s)).rejects.toMatchObject({ code: 'conflict' });
    expect(s.passwords.replace).not.toHaveBeenCalled();
  });
});
