import { extname, join } from 'node:path';

import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Piscina } from 'piscina';

import { ConfigService } from '@/core/config/config.service';

import {
  ConversionSlots,
  type ReleaseSlot,
  type SlotRefusal,
} from './conversion-slots';
import type { TransformResult, TransformTask } from './worker/transform.worker';

/**
 * Converters run in a worker-thread pool (piscina), so a CPU-bound library never blocks the event
 * loop; the HTTP request still waits for its result (spec 2.0 §1.6). A conversion past its timeout
 * is aborted, and piscina terminates that thread: a stuck codec is stopped, not abandoned.
 * The timeout covers queueing too, so a saturated pool answers 504 instead of piling up.
 * At most threads + `TRANSFORMATION_QUEUE_SIZE` conversions run or wait at once, and at most
 * `CONVERSION_MAX_CONCURRENT_PER_USER` of one user; past that a conversion is turned away before it
 * starts (D102, D104).
 */
@Injectable()
export class TransformationPool implements OnModuleDestroy {
  private readonly logger = new Logger('Transformations');
  private readonly pool: Piscina;
  private readonly slots: ConversionSlots;

  constructor(config: ConfigService) {
    // `.ts` under ts-jest and ts-node (tests), `.js` in the build (D67).
    const extension = extname(__filename);
    const threads = config.get('TRANSFORMATION_WORKER_THREADS');
    const queue = config.get('TRANSFORMATION_QUEUE_SIZE');
    this.slots = new ConversionSlots(
      threads + queue,
      config.get('CONVERSION_MAX_CONCURRENT_PER_USER'),
    );
    this.pool = new Piscina({
      filename: join(__dirname, 'worker', `transform.worker${extension}`),
      maxThreads: threads,
      minThreads: 0,
      idleTimeout: 30_000,
      // The slots keep piscina's own queue within this. If piscina refused a task anyway, that
      // would be the D67 path (`converter_failed`, 503 with a history row), not `conversion_busy`.
      maxQueue: queue,
      execArgv:
        extension === '.ts' ? ['-r', 'ts-node/register/transpile-only'] : [],
    });
  }

  /** Why a conversion for this user would be turned away now, or null: before an upload is read. */
  check(userId: string): SlotRefusal | null {
    return this.slots.check(userId);
  }

  /** A conversion slot for this user, or why there is none (D102, D104). */
  admit(userId: string): ReleaseSlot | SlotRefusal {
    return this.slots.take(userId);
  }

  async run(task: TransformTask, timeoutMs: number): Promise<TransformResult> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      return (await this.pool.run(task, {
        signal: abort.signal,
      })) as TransformResult;
    } catch (error) {
      if (abort.signal.aborted) return { ok: false, code: 'timeout' };
      this.logger.warn(
        {
          event: 'transformation_pool',
          result: 'failure',
          category: error instanceof Error ? error.name : 'unknown',
        },
        'conversion worker failed',
      );
      return { ok: false, code: 'converter_failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.destroy();
  }
}
