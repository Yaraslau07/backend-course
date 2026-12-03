import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { AppException } from '@/core/errors/app.exception';
import type { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import type {
  ConverterDefinition,
  ConverterRegistry,
} from './converter-registry';
import type { TempArea } from './temp-area';
import type { SlotRefusal } from './conversion-slots';
import type { PendingQuota } from './pending-quota';
import type { TransformationPool } from './transformation-pool';
import {
  type ConversionRequest,
  TransformationService,
} from './transformation.service';
import { readUpload } from './upload-intake';
import type { TransformResult } from './worker/transform.worker';

jest.mock('./upload-intake', () => ({
  ...jest.requireActual<object>('./upload-intake'),
  readUpload: jest.fn(),
}));

const USER = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const KEY = 'a'.repeat(32);
const definition: ConverterDefinition = {
  type: 'file',
  source: 'csv',
  target: 'json',
  module: '/converters/csv-json.js',
  limits: { inputBytes: 100, outputBytes: 200, timeoutMs: 1000 },
};
const request = (
  fields: Partial<ConversionRequest> = {},
): ConversionRequest => ({
  userId: USER,
  type: 'file',
  source: 'csv',
  target: 'json',
  params: { a: 1 },
  input: { path: '/tmp/area/in', size: 10, extension: 'csv', mime: 'text/csv' },
  ...fields,
});

function setup(
  result: TransformResult | Error = {
    ok: true,
    contentType: 'application/json',
    extension: 'json',
    size: 42,
  },
  outputPath = '/tmp/area/out',
) {
  const query = jest.fn().mockResolvedValue([{ id: ID }]);
  const run = jest.fn(() =>
    result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
  );
  const remove = jest.fn().mockResolvedValue(undefined);
  const keep = jest.fn().mockResolvedValue(KEY);
  const removePending = jest.fn().mockResolvedValue(undefined);
  const release = jest.fn();
  const pool = {
    run,
    check: jest.fn((): SlotRefusal | null => null),
    admit: jest.fn((): (() => void) | SlotRefusal => release),
  };
  const quota = { allows: jest.fn().mockResolvedValue(true) };
  const limiter = { release: jest.fn().mockResolvedValue(undefined) };
  const registry = {
    find: jest.fn((type: string, source: string, target: string) =>
      type === 'file' && source === 'csv' && target === 'json'
        ? definition
        : undefined,
    ),
  };
  const service = new TransformationService(
    { query } as unknown as DataSource,
    registry as unknown as ConverterRegistry,
    pool as unknown as TransformationPool,
    {
      path: () => outputPath,
      remove,
      keep,
      removePending,
    } as unknown as TempArea,
    limiter as unknown as RateLimiter,
    quota as unknown as PendingQuota,
  );
  return {
    service,
    query,
    run,
    remove,
    keep,
    removePending,
    pool,
    release,
    limiter,
    quota,
  };
}
const codeOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return error instanceof AppException ? error.code : 'other';
  }
  return 'none';
};

describe('TransformationService.convert() (spec 2.0 §1.3.2 steps 5–9)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('runs the registered converter with its limits and writes a success row', async () => {
    const s = setup();
    expect(await s.service.convert(request())).toEqual({
      transformationId: ID,
      path: '/tmp/area/out',
      contentType: 'application/json',
      extension: 'json',
      size: 42,
      saveStatus: 'not_requested',
    });
    expect(s.keep).not.toHaveBeenCalled();
    expect(s.run).toHaveBeenCalledWith(
      {
        module: definition.module,
        inputPath: '/tmp/area/in',
        outputPath: '/tmp/area/out',
        params: { a: 1 },
        outputLimit: 200,
      },
      1000,
    );
    const [sql, params] = s.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO transformations');
    expect(params.slice(0, 7)).toEqual([
      USER,
      'file',
      'csv',
      'json',
      'success',
      10,
      42,
    ]);
    expect(params[8]).toBeNull();
    expect(s.remove).not.toHaveBeenCalled();
  });

  describe('save (spec 2.4 §1.3.1)', () => {
    const insert = (s: ReturnType<typeof setup>) =>
      s.query.mock.calls[0] as [string, unknown[]];

    it('keeps a copy and writes a pending row with its key', async () => {
      const s = setup();
      const result = await s.service.convert(request({ save: true }));
      expect(result.saveStatus).toBe('pending');
      expect(s.keep).toHaveBeenCalledWith('/tmp/area/out');
      expect(insert(s)[1].slice(9)).toEqual(['pending', KEY]);
    });

    it('returns the file and writes an error row when no copy can be made', async () => {
      const s = setup();
      s.keep.mockResolvedValue(null);
      const result = await s.service.convert(request({ save: true }));
      expect(result.saveStatus).toBe('error');
      expect(insert(s)[1].slice(9)).toEqual(['error', null]);
    });

    it('asks the pending quota for the result size (D105)', async () => {
      const s = setup();
      await s.service.convert(request({ save: true }));
      expect(s.quota.allows).toHaveBeenCalledWith(USER, 42);
    });

    it('over the pending quota: the file is returned, no copy kept, an error row (D105)', async () => {
      const s = setup();
      s.quota.allows.mockResolvedValue(false);
      const result = await s.service.convert(request({ save: true }));
      expect(result.saveStatus).toBe('error');
      expect(s.keep).not.toHaveBeenCalled();
      expect(insert(s)[1].slice(9)).toEqual(['error', null]);
    });

    it('a quota that cannot be read keeps no copy either', async () => {
      const s = setup();
      s.quota.allows.mockRejectedValue(new Error('db down'));
      const result = await s.service.convert(request({ save: true }));
      expect(result.saveStatus).toBe('error');
      expect(s.keep).not.toHaveBeenCalled();
    });

    it('no save requested: the quota is not read', async () => {
      const s = setup();
      await s.service.convert(request());
      expect(s.quota.allows).not.toHaveBeenCalled();
    });

    it('keeps nothing for a failed conversion', async () => {
      const s = setup({ ok: false, code: 'invalid_input' });
      await codeOf(() => s.service.convert(request({ save: true })));
      expect(s.keep).not.toHaveBeenCalled();
      expect(insert(s)[1].slice(9)).toEqual(['not_requested', null]);
    });

    it('removes the copy when the history row cannot be written', async () => {
      const s = setup();
      s.query.mockRejectedValue(new Error('down'));
      expect(
        await codeOf(() => s.service.convert(request({ save: true }))),
      ).toBe('service_unavailable');
      expect(s.removePending).toHaveBeenCalledWith(KEY);
    });

    it('logs the final image size when the converter reports it', async () => {
      const s = setup({
        ok: true,
        contentType: 'image/png',
        extension: 'png',
        size: 5,
        width: 7,
        height: 9,
      });
      const log = jest.spyOn(Logger.prototype, 'log');
      await s.service.convert(request());
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ width: 7, height: 9 }),
        'transformation finished',
      );
    });
  });

  it.each([
    ['invalid_input', 'invalid_file'],
    ['structure_mismatch', 'invalid_file'],
    ['unsafe_input', 'invalid_file'],
    ['content_mismatch', 'unsupported_media_type'],
    ['result_too_large', 'payload_too_large'],
    ['timeout', 'gateway_timeout'],
    ['converter_failed', 'service_unavailable'],
  ] as const)(
    'a converter result %s is recorded and answered as %s, and the output removed',
    async (errorCode, httpCode) => {
      const s = setup({ ok: false, code: errorCode });
      expect(await codeOf(() => s.service.convert(request()))).toBe(httpCode);
      const [, params] = s.query.mock.calls[0] as [string, unknown[]];
      expect(params[4]).toBe('error');
      expect(params[6]).toBeNull();
      expect(params[8]).toBe(errorCode);
      expect(s.remove).toHaveBeenCalledWith('/tmp/area/out');
    },
  );

  it('a pool that rejects is a converter failure', async () => {
    const s = setup(new Error('queue full'));
    expect(await codeOf(() => s.service.convert(request()))).toBe(
      'service_unavailable',
    );
    expect((s.query.mock.calls[0] as [string, unknown[]])[1][8]).toBe(
      'converter_failed',
    );
  });

  it('an unregistered pair is 415 and an input over its limit 413, neither recorded', async () => {
    const s = setup();
    expect(
      await codeOf(() => s.service.convert(request({ target: 'xml' }))),
    ).toBe('unsupported_media_type');
    expect(
      await codeOf(() =>
        s.service.convert(
          request({ input: { ...request().input, size: 101 } }),
        ),
      ),
    ).toBe('payload_too_large');
    expect(s.run).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
  });

  it('a failed history write returns no result: 503 and the output removed', async () => {
    const s = setup();
    s.query.mockRejectedValueOnce(new Error('db down'));
    expect(await codeOf(() => s.service.convert(request()))).toBe(
      'service_unavailable',
    );
    expect(s.remove).toHaveBeenCalledWith('/tmp/area/out');
  });
});

describe('TransformationService.handle(): admission (issue #24, D102)', () => {
  const upload = {
    file: {
      path: '/tmp/area/in',
      size: 10,
      extension: 'csv',
      mime: 'text/csv',
    },
    fields: { targetFormat: 'json' },
  };
  const operation = {
    type: 'file' as const,
    fields: ['targetFormat'],
    maxFileBytes: 100,
    limitFor: () => 100,
    resolve: jest.fn(() => ({ source: 'csv', target: 'json', params: {} })),
  };
  const reply = {} as never;
  const httpRequest = { ip: '203.0.113.7' } as never;
  const refunded = (s: ReturnType<typeof setup>) =>
    expect(s.limiter.release.mock.calls).toEqual([
      ['conversion_user', [USER]],
      ['conversion_ip', ['203.0.113.7']],
    ]);
  const read = readUpload as jest.MockedFunction<typeof readUpload>;
  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof AppException) return error;
    }
    throw new Error('expected an AppException');
  };

  beforeEach(() => {
    read.mockReset().mockResolvedValue(upload);
    operation.resolve.mockClear();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('a full pool refuses before the upload is read: 503 conversion_busy with Retry-After', async () => {
    const s = setup();
    s.pool.check.mockReturnValue('busy');
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('conversion_busy');
    expect(error.extras?.retryAfterSeconds).toBeGreaterThan(0);
    expect(read).not.toHaveBeenCalled();
    expect(s.pool.admit).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
    refunded(s);
  });

  it('no free slot after the upload: 503, no conversion, no history row, upload removed', async () => {
    const s = setup();
    s.pool.admit.mockReturnValue('busy');
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('conversion_busy');
    expect(error.extras?.retryAfterSeconds).toBeGreaterThan(0);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
    expect(s.remove).toHaveBeenCalledWith('/tmp/area/in');
    refunded(s);
  });

  it("the user's own conversions in progress: 429 conversions_in_progress before the upload, not refunded (D104, D106)", async () => {
    const s = setup();
    s.pool.check.mockReturnValue('user_busy');
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('conversions_in_progress');
    expect(error.extras?.retryAfterSeconds).toBeGreaterThan(0);
    expect(s.pool.check).toHaveBeenCalledWith(USER);
    expect(read).not.toHaveBeenCalled();
    // The caller's own doing: the hits stay counted (D106).
    expect(s.limiter.release).not.toHaveBeenCalled();
  });

  it("the user's share taken while uploading: 429, no conversion, no row, upload removed (D104)", async () => {
    const s = setup();
    s.pool.admit.mockReturnValue('user_busy');
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('conversions_in_progress');
    expect(s.pool.admit).toHaveBeenCalledWith(USER);
    expect(s.run).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
    expect(s.remove).toHaveBeenCalledWith('/tmp/area/in');
    expect(s.limiter.release).not.toHaveBeenCalled();
  });

  it('a failed refund still answers conversion_busy', async () => {
    const s = setup();
    s.pool.check.mockReturnValue('busy');
    s.limiter.release.mockRejectedValue(new Error('db down'));
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('conversion_busy');
  });

  it('a refused request (bad parameters) never takes a slot', async () => {
    const s = setup();
    operation.resolve.mockImplementationOnce(() => {
      throw new AppException('bad_request');
    });
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('bad_request');
    expect(s.pool.admit).not.toHaveBeenCalled();
  });

  it('the slot is given back when the conversion fails', async () => {
    const s = setup({ ok: false, code: 'invalid_input' });
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('invalid_file');
    expect(s.pool.admit).toHaveBeenCalledTimes(1);
    expect(s.release).toHaveBeenCalledTimes(1);
    expect(s.limiter.release).not.toHaveBeenCalled();
  });

  it('the slot is given back once the result is ready, even if it cannot be opened', async () => {
    // The output path doesn't exist, so the response step answers 503 after a successful conversion.
    const s = setup(undefined, join(tmpdir(), randomUUID(), 'out'));
    const error = await refusal(() =>
      s.service.handle(USER, httpRequest, reply, operation),
    );
    expect(error.code).toBe('service_unavailable');
    expect(s.run).toHaveBeenCalledTimes(1);
    expect(s.release).toHaveBeenCalledTimes(1);
  });
});
