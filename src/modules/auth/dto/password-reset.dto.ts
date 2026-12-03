import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength } from 'class-validator';

import { EMAIL_MAX_LENGTH, normalizeEmail } from '@/modules/users/normalize';

import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password-hasher';
import { PasswordPolicy } from './password-policy';

/** Issue #25 (D97): the address to send a reset to. The answer is the same whether it exists. */
export class PasswordForgotDto {
  @ApiProperty({ example: 'user@example.com', maxLength: EMAIL_MAX_LENGTH })
  @Transform(({ value }) => normalizeEmail(value))
  @IsEmail()
  @MaxLength(EMAIL_MAX_LENGTH)
  email!: string;
}

/** The link's token and the new password (D97, D100: reset is by link only). */
export class PasswordResetDto {
  @ApiProperty({ description: 'The `token` from the link fragment.' })
  @IsString()
  @MaxLength(200)
  token!: string;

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
