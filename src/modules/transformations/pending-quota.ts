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

  /**
   * Whether one more copy of `bytes` fits. A database failure is thrown to the caller. Two
   * conversions of one user finishing at once can both pass: the overshoot is bounded by the
   * user's share of the pool (D104) times the largest result.
   */
  async allows(userId: string, bytes: number): Promise<boolean> {
    const [row] = await this.db.query<
      { mine: string | number; total: string | number }[]
    >(
      `SELECT coalesce(sum(output_size) FILTER (WHERE user_id = $1), 0) AS mine,
              coalesce(sum(output_size), 0) AS total
         FROM transformations
        WHERE storage_status = 'pending'`,
      [userId],
    );
    return (
      Number(row.mine) + bytes <=
        this.config.get('TRANSFORMATION_PENDING_MAX_BYTES_PER_USER') &&
      Number(row.total) + bytes <=
        this.config.get('TRANSFORMATION_PENDING_MAX_BYTES')
    );
  }
}
