import { PrimaryGeneratedColumn } from 'typeorm';

import { ChallengeBase, ChallengeEntity } from './challenge-base.entity';

/** Issue #25 (D97): forgot password and the admin reset's mail. */
@ChallengeEntity('password_reset_challenges')
export class PasswordResetChallenge extends ChallengeBase {
  @PrimaryGeneratedColumn('uuid', {
    primaryKeyConstraintName: 'pk_password_reset_challenges',
  })
  id: string;
}
