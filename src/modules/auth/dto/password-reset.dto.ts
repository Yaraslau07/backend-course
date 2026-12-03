import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, Matches, MaxLength } from 'class-validator';

import { AppException } from '@/core/errors/app.exception';
import { EMAIL_MAX_LENGTH, normalizeEmail } from '@/modules/users/normalize';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password-hasher';
import type { ResetRef } from '../password-reset.service';
import { Omittable } from './omittable';
import { PasswordPolicy } from './password-policy';

/** Issue #25 (D97): the address to send a reset to. The answer is the same whether it exists. */
export class PasswordForgotDto {
  @ApiProperty({ example: 'user@example.com', maxLength: EMAIL_MAX_LENGTH })
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email!: string;
}

/**
 * Exactly one variant: `email` + `code` (OTP), or `token` (magic link), plus the new password. A
 * code is named by the account's email, not a challenge id, so forgot never hands one out (D97).
 */
export class PasswordResetDto {
  @ApiPropertyOptional({
    example: 'user@example.com',
    description: 'OTP: the address the code was sent to.',
  })
  @Omittable()
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email?: string;

  @ApiPropertyOptional({ example: '048213' })
  @Omittable()
  @Matches(/^\d{6}$/)
  code?: string;

  @ApiPropertyOptional({ description: 'Magic link: from the link fragment.' })
  @Omittable()
  @IsString()
  @MaxLength(200)
  token?: string;

  @ApiProperty({
    example: 'new horse 2',
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_LENGTH,
    description: 'The registration policy; nothing is trimmed.',
  })
  @IsString()
  @PasswordPolicy()
  newPassword!: string;
}

export function resetRef(dto: PasswordResetDto): ResetRef {
  const otp = dto.email !== undefined && dto.code !== undefined;
  const link = dto.token !== undefined;
  const partial = (dto.email !== undefined) !== (dto.code !== undefined);
  if (otp === link || partial)
    throw new AppException('validation_failed', {
      errors: [{ field: 'body', rules: ['exactlyOneVariant'] }],
    });
  return link ? { token: dto.token! } : { email: dto.email!, code: dto.code! };
}
