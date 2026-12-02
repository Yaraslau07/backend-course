import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Issue #27 (D83): a per-user session version, signed into both JWTs as `sv`. Existing rows start
 * at 0, which is what a token without the claim reads as, so no one is signed out by the deploy.
 */
export class SessionVersion1796224132393 implements MigrationInterface {
  name = 'SessionVersion1796224132393';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE "users" ADD "session_version" integer NOT NULL DEFAULT 0`,
    );
    await runner.query(
      `ALTER TABLE "users" ADD CONSTRAINT "ck_users_session_version" CHECK ("session_version" >= 0)`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE "users" DROP CONSTRAINT "ck_users_session_version"`,
    );
    await runner.query(`ALTER TABLE "users" DROP COLUMN "session_version"`);
  }
}
