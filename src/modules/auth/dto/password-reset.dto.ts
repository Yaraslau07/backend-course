import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

import { AppException } from '@/core/errors/app.exception';
import { EMAIL_MAX_LENGTH, normalizeEmail } from '@/modules/users/normalize';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password-hasher';
import type { ResetRef } from '../password-reset.service';
import { PasswordPolicy } from './password-policy';

/** Issue #25 (D97): the address to send a reset to. The answer is the same whether it exists. */
export class PasswordForgotDto {
  @ApiProperty({ example: 'user@example.com', maxLength: EMAIL_MAX_LENGTH })
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email!: string;
}

export class PasswordResendDto {
  @ApiProperty({ format: 'uuid', description: 'From the 202 response.' })
  @IsUUID('all')
  challengeId!: string;
}

/** Exactly one variant: `challengeId` + `code` (OTP), or `token` (magic link), plus the new password. */
export class PasswordResetDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'OTP: from the 202.' })
  @IsOptional()
  @IsUUID('all')
  challengeId?: string;

  @ApiPropertyOptional({ example: '048213' })
  @IsOptional()
  @Matches(/^\d{6}$/)
  code?: string;

  @ApiPropertyOptional({ description: 'Magic link: from the link fragment.' })
  @IsOptional()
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
  const otp = dto.challengeId !== undefined && dto.code !== undefined;
  const link = dto.token !== undefined;
  const partial = (dto.challengeId !== undefined) !== (dto.code !== undefined);
  if (otp === link || partial)
    throw new AppException('validation_failed', {
      errors: [{ field: 'body', rules: ['exactlyOneVariant'] }],
    });
  return link
    ? { token: dto.token! }
    : { challengeId: dto.challengeId!, code: dto.code! };
}
