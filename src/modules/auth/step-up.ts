import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';

import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';

import { PasswordHasher } from './password-hasher';

export function stepUpPassword(value: unknown): string {
  throw new Error(`not implemented: ${typeof value}`);
}

@Injectable()
export class StepUpAuth {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly hasher: PasswordHasher,
    private readonly limiter: RateLimiter,
  ) {}

  verify(userId: string, password: string, operation: string): Promise<string> {
    void [this.db, this.hasher, this.limiter, userId, password, operation];
    throw new Error('not implemented');
  }

  assertCurrent(
    manager: EntityManager,
    userId: string,
    verifiedHash: string,
  ): Promise<void> {
    void [manager, userId, verifiedHash];
    throw new Error('not implemented');
  }
}
