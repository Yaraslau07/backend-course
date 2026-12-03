import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';

/**
 * How many bytes of saved results may wait in the temporary area for their background write
 * (issue #24, D105): per user and in total, counted from the `pending` history rows.
 */
@Injectable()
export class PendingQuota {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
  ) {}

  /** Whether one more copy of `bytes` fits. A database failure is thrown to the caller. */
  allows(userId: string, bytes: number): Promise<boolean> {
    void this.db;
    void this.config;
    throw new Error(`not implemented: ${userId} ${bytes}`);
  }
}
