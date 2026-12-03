import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';

/** How long a revoked or expired session row is kept, for audit, before it is deleted (D90). */
export const SESSION_RETENTION_DAYS = 30;
const BATCH = 500;
const MAX_BATCHES = 20;
const INTERVAL_MS = 10 * 60 * 1000;

/**
 * Deletes session rows revoked or expired more than `SESSION_RETENTION_DAYS` ago: every 10
 * minutes, in batches, never overlapping itself. Live sessions are never touched. Tests call
 * `run()` themselves. Several instances may sweep at once; each `DELETE` takes its own rows.
 */
@Injectable()
export class AuthSessionRetention implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Auth');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    if (this.config.get('NODE_ENV') === 'test') return;
    this.timer = setInterval(() => {
      void this.run().catch(() =>
        this.logger.warn(
          { event: 'session_retention', category: 'database' },
          'session retention unavailable',
        ),
      );
    }, INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /** One sweep; returns how many rows it deleted. */
  async run(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let total = 0;
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const [, count] = await this.db.query<[unknown[], number]>(
          `DELETE FROM auth_sessions
            WHERE id IN (
              SELECT id FROM auth_sessions
               WHERE revoked_at < clock_timestamp() - make_interval(days => $1)
                  OR expires_at < clock_timestamp() - make_interval(days => $1)
               LIMIT $2)`,
          [SESSION_RETENTION_DAYS, BATCH],
        );
        total += count;
        if (count < BATCH) break;
      }
      if (total > 0)
        this.logger.log(
          { event: 'session_retention', deleted: total },
          'old sessions deleted',
        );
      return total;
    } finally {
      this.running = false;
    }
  }
}
