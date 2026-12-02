import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export const REUSE_GRACE_SECONDS = 10;

export interface SessionRef {
  id: string;
  generation: number;
}

export type Rotation =
  | { kind: 'rotated'; session: SessionRef }
  | { kind: 'concurrent' }
  | { kind: 'reuse' }
  | { kind: 'invalid' };

export type RevokeReason = 'logout' | 'reuse_detected';

@Injectable()
export class AuthSessions {
  create(manager: EntityManager, userId: string): Promise<SessionRef> {
    throw new Error(`not implemented: ${typeof manager} ${userId}`);
  }

  rotate(
    manager: EntityManager,
    userId: string,
    sid: string,
    generation: number,
  ): Promise<Rotation> {
    throw new Error(
      `not implemented: ${typeof manager} ${userId} ${sid} ${generation}`,
    );
  }

  advance(
    manager: EntityManager,
    userId: string,
    sid: string,
  ): Promise<SessionRef | null> {
    throw new Error(`not implemented: ${typeof manager} ${userId} ${sid}`);
  }

  revoke(
    manager: EntityManager,
    userId: string,
    sid: string,
    reason: RevokeReason,
  ): Promise<boolean> {
    throw new Error(
      `not implemented: ${typeof manager} ${userId} ${sid} ${reason}`,
    );
  }
}
