import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';

export const SESSION_RETENTION_DAYS = 30;

@Injectable()
export class AuthSessionRetention implements OnModuleInit, OnModuleDestroy {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    void [this.db, this.config];
  }

  onModuleDestroy(): void {}

  run(): Promise<number> {
    throw new Error('not implemented');
  }
}
