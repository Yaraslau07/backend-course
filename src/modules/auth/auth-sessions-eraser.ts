import { Injectable, type OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import {
  type EraseResult,
  type UserDataEraser,
  UserDataErasers,
} from '@/modules/erasure/user-data-erasers';

/**
 * The auth module's user data: the user's session rows (issue #26, D90, D94). Every session is
 * already dead, since only an active user authenticates, and none can start again: login and the
 * access check both refuse a `deleting` user. One statement, no user lock, so the worker's final
 * transaction doesn't take a session lock after the job's (lock order: … → session → job).
 * Idempotent: no rows, or a second call, both succeed; a thrown error is retried by the registry.
 */
@Injectable()
export class AuthSessionsEraser implements UserDataEraser, OnModuleInit {
  readonly owner = 'sessions';

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly erasers: UserDataErasers,
  ) {}

  onModuleInit(): void {
    this.erasers.register(this);
  }

  async eraseUserData(userId: string): Promise<EraseResult> {
    // Only for an account being deleted: a job/user mismatch must never sign a live user out. The
    // worker's final transaction refuses such a job anyway, so a no-op here is safe.
    await this.db.query(
      `DELETE FROM auth_sessions
        WHERE user_id = $1
          AND EXISTS (SELECT 1 FROM users WHERE id = $1 AND status IN ('deleting', 'deleted'))`,
      [userId],
    );
    return { result: 'succeeded' };
  }
}
