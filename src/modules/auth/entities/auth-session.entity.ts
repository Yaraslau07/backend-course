import {
  Check,
  Column,
  Entity,
  ForeignKey,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { timestamp, timestampNow } from '../../../database/columns';

import { User } from '../../users/entities/user.entity';

export const SESSION_REVOKED_REASONS = ['logout', 'reuse_detected'] as const;
export type SessionRevokedReason = (typeof SESSION_REVOKED_REASONS)[number];

/**
 * One row per login (issue #26, D90), named by `sid` in both tokens. It stores no token, IP or
 * user agent: only the session's rotation step, expiry and revocation. A user's rows are deleted
 * when the account is anonymized; old revoked or expired rows by `AuthSessionRetention`.
 */
@Entity('auth_sessions')
@Index('idx_auth_sessions_user_id', ['userId'])
@Index('idx_auth_sessions_expires_at', ['expiresAt'])
@Index('idx_auth_sessions_revoked_at', ['revokedAt'])
@Check('ck_auth_sessions_generation', `"refresh_generation" >= 0`)
@Check(
  'ck_auth_sessions_revoked',
  `("revoked_at" IS NULL) = ("revoked_reason" IS NULL)`,
)
@ForeignKey(() => User, ['userId'], ['id'], { name: 'fk_auth_sessions_user' })
export class AuthSession {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'pk_auth_sessions',
  })
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /** Rotation step: the only refresh token that works carries this value as `gen` (D91). */
  @Column({ name: 'refresh_generation', type: 'integer', default: 0 })
  refreshGeneration: number;

  @Column(timestampNow('created_at'))
  createdAt: Date;

  /** The last rotation (or the login); the reuse grace window is measured from here. */
  @Column(timestampNow('last_used_at'))
  lastUsedAt: Date;

  /** Slides with each new refresh token: 30 days from the last rotation. */
  @Column(timestamp('expires_at'))
  expiresAt: Date;

  @Column(timestamp('revoked_at', { nullable: true }))
  revokedAt: Date | null;

  @Column({
    name: 'revoked_reason',
    type: 'enum',
    enum: SESSION_REVOKED_REASONS,
    enumName: 'auth_session_revoked_reason',
    nullable: true,
  })
  revokedReason: SessionRevokedReason | null;
}
