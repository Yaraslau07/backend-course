import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import sharp from 'sharp';
import { DataSource } from 'typeorm';

import type { AppConfig } from '@/core/config/config.types';
import { RbacPermissionSeeds } from '@/modules/rbac/permission-seeds';
import { TransformationPool } from '@/modules/transformations/transformation-pool';

import { ip } from './utils/auth';
import { createTestApp } from './utils/create-test-app';
import { LogCapture } from './utils/log-capture';
import { type Actor, actorWithRoles, ensureBootstrapped } from './utils/rbac';
import { resetRateLimits } from './utils/rate-limits';
import { TransformProbeModule } from './utils/transform-probe.module';

/**
 * Issue #24: conversions are rate limited per user and per IP, text and image together (D101),
 * and a full pool turns work away before it starts (D102).
 * One capture for both apps in this file (nestjs-pino keeps the first root logger, D22).
 */
const logs = new LogCapture();
const sensitive: string[] = [];
let config: AppConfig;
let temp: string;

type Part =
  | { field: string; value: string }
  | { file: string; name: string; type?: string; content: string | Buffer };

function multipart(parts: Part[]) {
  const boundary = `----c24${randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ('field' in part) {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.field}"\r\n\r\n${part.value}\r\n`,
        ),
      );
    } else {
      chunks.push(
        Buffer.from(
          `Content-Disposition: form-data; name="${part.file}"; filename="${part.name}"\r\n` +
            `Content-Type: ${part.type ?? 'application/octet-stream'}\r\n\r\n`,
        ),
        Buffer.from(part.content),
        Buffer.from('\r\n'),
      );
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(chunks),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

function post(
  app: NestFastifyApplication,
  url: string,
  actor: Actor,
  parts: Part[],
  address = ip(),
) {
  const body = multipart(parts);
  return app.inject({
    method: 'POST',
    url,
    cookies: actor.cookies,
    payload: body.payload,
    headers: body.headers,
    remoteAddress: address,
  });
}

const CSV = 'name,city\nAda,London\n';
const text = (
  app: NestFastifyApplication,
  actor: Actor,
  address?: string,
  name = 'secret-people.csv',
) =>
  post(
    app,
    '/api/convert',
    actor,
    [
      { field: 'targetFormat', value: 'json' },
      { file: 'file', name, type: 'text/csv', content: CSV },
    ],
    address,
  );

let png: Buffer;
const image = (app: NestFastifyApplication, actor: Actor, address?: string) =>
  post(
    app,
    '/api/images/convert',
    actor,
    [
      { field: 'targetFormat', value: 'jpeg' },
      {
        file: 'file',
        name: 'secret-photo.png',
        type: 'image/png',
        content: png,
      },
    ],
    address,
  );

async function rowCount(app: NestFastifyApplication, userId: string) {
  const [row] = await app
    .get(DataSource)
    .query<
      { count: number }[]
    >(`SELECT count(*)::int AS count FROM transformations WHERE user_id = $1`, [userId]);
  return row.count;
}

/** Waits until `condition` holds (a request has really taken its slot), rather than sleeping. */
async function until(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(async () => {
  png = await sharp({
    create: { width: 4, height: 4, channels: 3, background: '#336699' },
  })
    .png()
    .toBuffer();
  temp = await mkdtemp(join(tmpdir(), 'c24-limits-'));
});
afterAll(async () => {
  logs.expectNoLeaks(config, sensitive);
  await rm(temp, { recursive: true, force: true });
});

describe('conversion rate limits (D101)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app, config } = await createTestApp({
      logs,
      env: {
        TRANSFORMATION_TEMP_DIR: temp,
        CONVERSION_RATE_LIMIT_USER_PER_MINUTE: '2',
        CONVERSION_RATE_LIMIT_IP_PER_MINUTE: '3',
      },
    }));
    await ensureBootstrapped(app);
    await app.get(RbacPermissionSeeds).applyAll();
    await resetRateLimits(app);
  });
  afterAll(async () => {
    await app.close();
  });

  it('text and image share one per-user budget; the next one is 429 with Retry-After and no history row', async () => {
    const actor = await actorWithRoles(app, ['user']);
    expect((await text(app, actor)).statusCode).toBe(200);
    expect((await image(app, actor)).statusCode).toBe(200);

    const refused = await image(app, actor);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: 'too_many_requests' });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
    expect((await text(app, actor)).statusCode).toBe(429);
    expect(await rowCount(app, actor.id)).toBe(2);
  });

  it('the 429 comes before the body is read', async () => {
    const actor = await actorWithRoles(app, ['user']);
    await text(app, actor);
    await text(app, actor);
    // An unsupported extension would be 415, a non-multipart body 415 too: the limit answers first.
    expect((await text(app, actor, ip(), 'secret.exe')).statusCode).toBe(429);
    const plain = await app.inject({
      method: 'POST',
      url: '/api/convert',
      cookies: actor.cookies,
      payload: 'not multipart',
      headers: { 'content-type': 'text/plain' },
      remoteAddress: ip(),
    });
    expect(plain.statusCode).toBe(429);
  });

  it('every request counts, including one the handler then refuses', async () => {
    const actor = await actorWithRoles(app, ['user']);
    expect((await text(app, actor, ip(), 'secret.exe')).statusCode).toBe(415);
    expect((await text(app, actor)).statusCode).toBe(200);
    expect((await text(app, actor)).statusCode).toBe(429);
  });

  it('the per-IP budget is shared by every user behind the address', async () => {
    const address = ip();
    const users = await Promise.all(
      [0, 1, 2, 3].map(() => actorWithRoles(app, ['user'])),
    );
    expect((await text(app, users[0], address)).statusCode).toBe(200);
    expect((await image(app, users[1], address)).statusCode).toBe(200);
    expect((await text(app, users[2], address)).statusCode).toBe(200);
    const refused = await text(app, users[3], address);
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(await rowCount(app, users[3].id)).toBe(0);
    // Elsewhere, the same user is fine.
    expect((await text(app, users[3])).statusCode).toBe(200);
  });

  it('the lists of directions are not limited', async () => {
    const actor = await actorWithRoles(app, ['user']);
    await text(app, actor);
    await text(app, actor);
    for (const url of ['/api/convert/formats', '/api/images/convert/formats']) {
      for (let i = 0; i < 3; i += 1) {
        const res = await app.inject({
          method: 'GET',
          url,
          cookies: actor.cookies,
          remoteAddress: ip(),
        });
        expect(res.statusCode).toBe(200);
      }
    }
  });
});

describe('a full pool turns conversions away before they start (D102)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({
      logs,
      imports: [TransformProbeModule],
      env: {
        TRANSFORMATION_TEMP_DIR: temp,
        TRANSFORMATION_WORKER_THREADS: '1',
        TRANSFORMATION_QUEUE_SIZE: '0',
        // One conversion per user: the busy refusal must give its hit back, or `served` is 429.
        CONVERSION_RATE_LIMIT_USER_PER_MINUTE: '1',
      },
    }));
    await ensureBootstrapped(app);
    await app.get(RbacPermissionSeeds).applyAll();
    await resetRateLimits(app);
  });
  afterAll(async () => {
    await app.close();
  });

  const probe = (actor: Actor, mode?: string) =>
    post(app, '/test/transform', actor, [
      { field: 'targetFormat', value: 'upper' },
      ...(mode ? [{ field: 'mode', value: mode }] : []),
      { file: 'file', name: 'secret-input.probe', content: 'hello' },
    ]);

  it('503 conversion_busy with Retry-After, no history row and no rate-limit hit while the only slot is taken; served afterwards', async () => {
    const [busy, waiting] = await Promise.all([
      actorWithRoles(app, ['user']),
      actorWithRoles(app, ['user']),
    ]);
    const hang = probe(busy, 'hang');
    const pool = app.get(TransformationPool);
    await until(() => pool.check(waiting.id) === 'busy');

    const refused = await probe(waiting);
    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ code: 'conversion_busy' });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(await rowCount(app, waiting.id)).toBe(0);

    expect((await hang).statusCode).toBe(504);
    const served = await probe(waiting);
    expect(served.statusCode).toBe(200);
    expect(served.body).toBe('HELLO');
    expect(await rowCount(app, waiting.id)).toBe(1);

    const busyLine = logs
      .lines()
      .find(
        (line) => line.event === 'transformation' && line.result === 'busy',
      );
    expect(busyLine).toMatchObject({ userId: waiting.id });
  });
});

describe("one user's share of the pool (D104) and the pending quota (D105)", () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({
      logs,
      imports: [TransformProbeModule],
      env: {
        TRANSFORMATION_TEMP_DIR: temp,
        TRANSFORMATION_WORKER_THREADS: '2',
        TRANSFORMATION_QUEUE_SIZE: '2',
        CONVERSION_MAX_CONCURRENT_PER_USER: '1',
        // Three conversions per user: the hang, the refusal (counted, D106) and one more.
        CONVERSION_RATE_LIMIT_USER_PER_MINUTE: '3',
        TRANSFORMATION_PENDING_MAX_BYTES_PER_USER: '10',
      },
    }));
    await ensureBootstrapped(app);
    await app.get(RbacPermissionSeeds).applyAll();
    await resetRateLimits(app);
  });
  afterAll(async () => {
    await app.close();
  });

  const probe = (
    actor: Actor,
    options: { mode?: string; save?: boolean } = {},
  ) =>
    post(app, '/test/transform', actor, [
      { field: 'targetFormat', value: 'upper' },
      ...(options.mode ? [{ field: 'mode', value: options.mode }] : []),
      ...(options.save ? [{ field: 'save', value: 'true' }] : []),
      { file: 'file', name: 'secret-input.probe', content: 'hello' },
    ]);

  it('a second conversion of the same user is 429 conversions_in_progress and still counted; others are served', async () => {
    const [first, other] = await Promise.all([
      actorWithRoles(app, ['user']),
      actorWithRoles(app, ['user']),
    ]);
    const hang = probe(first, { mode: 'hang' });
    const pool = app.get(TransformationPool);
    await until(() => pool.check(first.id) === 'user_busy');

    const refused = await probe(first);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: 'conversions_in_progress' });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);

    const served = await probe(other);
    expect(served.statusCode).toBe(200);

    expect((await hang).statusCode).toBe(504);
    // The hang's row only: the refusal wrote none.
    expect(await rowCount(app, first.id)).toBe(1);
    const after = await probe(first);
    expect(after.statusCode).toBe(200);
    // The refusal kept its rate-limit hit (D106): hang + refusal + this one use up all three.
    expect((await probe(first)).statusCode).toBe(429);

    const line = logs
      .lines()
      .find(
        (entry) =>
          entry.event === 'transformation' && entry.result === 'user_busy',
      );
    expect(line).toMatchObject({ userId: first.id });
  });

  it('saves past the per-user pending quota are refused: the file is returned, X-Save-Status error', async () => {
    const actor = await actorWithRoles(app, ['user']);
    // 'HELLO' is 5 bytes: two fit in 10, the third doesn't (the worker is off in tests).
    for (const status of ['pending', 'pending', 'error']) {
      // A fresh rate-limit window each time: this test is about the quota.
      await resetRateLimits(app);
      const res = await probe(actor, { save: true });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('HELLO');
      expect(res.headers['x-save-status']).toBe(status);
    }
    const [row] = await app
      .get(DataSource)
      .query<
        { storage_status: string; stored_file_key: string | null }[]
      >(`SELECT storage_status, stored_file_key FROM transformations WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [actor.id]);
    expect(row).toEqual({ storage_status: 'error', stored_file_key: null });
    const line = logs
      .lines()
      .find(
        (entry) =>
          entry.event === 'transformation' && entry.saveError === 'quota',
      );
    expect(line).toMatchObject({ userId: actor.id, saveStatus: 'error' });

    // Another user's quota is untouched.
    const other = await actorWithRoles(app, ['user']);
    const res = await probe(other, { save: true });
    expect(res.headers['x-save-status']).toBe('pending');
  });
});
