import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Issue #25 (D97): the password-reset challenge table, the same shape as the other four challenge
 * tables (D13), with its own constraint names. The shared enum types already exist.
 */

export class PasswordResetChallenges1796290622916 implements MigrationInterface {
  name = 'PasswordResetChallenges1796290622916';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "password_reset_challenges" ("user_id" uuid NOT NULL, "method" "public"."challenge_method" NOT NULL, "secret_hash" bytea NOT NULL, "attempts" smallint NOT NULL DEFAULT '0', "last_sent_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(), "consumed_at" TIMESTAMP(3) WITH TIME ZONE, "consumed_reason" "public"."challenge_consumed_reason", "created_at" TIMESTAMP(3) WITH TIME ZONE NOT NULL DEFAULT now(), "id" uuid NOT NULL DEFAULT gen_random_uuid(), CONSTRAINT "ck_password_reset_challenges_attempts" CHECK ("attempts" BETWEEN 0 AND 5), CONSTRAINT "ck_password_reset_challenges_consumed" CHECK (("consumed_at" IS NULL) = ("consumed_reason" IS NULL)), CONSTRAINT "ck_password_reset_challenges_secret_hash" CHECK (octet_length("secret_hash") = 32), CONSTRAINT "pk_password_reset_challenges" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "uq_password_reset_challenges_outstanding" ON "password_reset_challenges" ("user_id") WHERE "consumed_at" IS NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_password_reset_challenges_user" ON "password_reset_challenges" ("user_id") `,
    );
    await queryRunner.query(
      `ALTER TABLE "password_reset_challenges" ADD CONSTRAINT "fk_password_reset_challenges_user" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "password_reset_challenges" DROP CONSTRAINT "fk_password_reset_challenges_user"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."idx_password_reset_challenges_user"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."uq_password_reset_challenges_outstanding"`,
    );
    await queryRunner.query(`DROP TABLE "password_reset_challenges"`);
  }
}
