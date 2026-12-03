import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { MailService } from '@/core/mail/mail.service';
import { RateLimiter } from '@/core/rate-limit/rate-limiter.service';
import { ChallengeEngine } from '@/modules/challenges/challenge-engine.service';

import { PasswordHasher } from './password-hasher';
import { PasswordWriter } from './password-writer';

export type ResetRef =
  | { challengeId: string; code: string }
  | { token: string };

/** Issue #25 (D97, D98): forgot password and the admin reset. Stub; implemented after the tests. */
@Injectable()
export class PasswordResetService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly hasher: PasswordHasher,
    private readonly challenges: ChallengeEngine,
    private readonly limiter: RateLimiter,
    private readonly mail: MailService,
    private readonly writer: PasswordWriter,
  ) {}

  forgot(email: string): Promise<Record<string, unknown>> {
    return this.todo(email);
  }

  resend(challengeId: string): Promise<Record<string, unknown>> {
    return this.todo(challengeId);
  }

  reset(ref: ResetRef, newPassword: string): Promise<void> {
    return this.todo(ref, newPassword);
  }

  adminReset(actor: string, target: string): Promise<{ emailSent: boolean }> {
    return this.todo(actor, target);
  }

  private todo(...args: unknown[]): Promise<never> {
    void [args, this.db, this.config, this.hasher, this.challenges];
    void [this.limiter, this.mail, this.writer];
    return Promise.reject(new Error('PasswordResetService: not implemented'));
  }
}
