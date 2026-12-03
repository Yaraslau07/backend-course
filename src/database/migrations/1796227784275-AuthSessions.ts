import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Issue #26 (D90): server-side sessions, one row per login, named by `sid` in both tokens. No
 * token, IP or user agent is stored. Tokens issued before this have no `sid` and stop working
 * (D93), so the table starts empty.
 */

export class AuthSessions1796227784275 implements MigrationInterface {
  name = 'AuthSessions1796227784275';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."auth_session_revoked_reason" AS ENUM('logout', 'reuse_detected')`,
    );
    await queryRunner.query(
      `CREATE TABLE "auth_sessions" ("id" uuid NOT NULL DEFAULT gen_random_uuid(), "user_id" uuid NOT NULL, "refresh_generation" integer NOT NULL DEFAULT '0', "created_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(), "last_used_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(), "expires_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL, "revoked_at" TIMESTAMP(3) WITH TIME ZONE, "revoked_reason" "public"."auth_session_revoked_reason", CONSTRAINT "ck_auth_sessions_revoked" CHECK (("revoked_at" IS NULL) = ("revoked_reason" IS NULL)), CONSTRAINT "ck_auth_sessions_generation" CHECK ("refresh_generation" >= 0), CONSTRAINT "pk_auth_sessions" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_auth_sessions_revoked_at" ON "auth_sessions" ("revoked_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_auth_sessions_expires_at" ON "auth_sessions" ("expires_at") `,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_auth_sessions_user_id" ON "auth_sessions" ("user_id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "auth_sessions" ADD CONSTRAINT "fk_auth_sessions_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "auth_sessions" DROP CONSTRAINT "fk_auth_sessions_user"`,
    );
    await queryRunner.query(`DROP INDEX "public"."idx_auth_sessions_user_id"`);
    await queryRunner.query(
      `DROP INDEX "public"."idx_auth_sessions_expires_at"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."idx_auth_sessions_revoked_at"`,
    );
    await queryRunner.query(`DROP TABLE "auth_sessions"`);
    await queryRunner.query(`DROP TYPE "public"."auth_session_revoked_reason"`);
  }
}
