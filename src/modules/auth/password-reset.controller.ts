import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { CurrentUserId } from '@/core/authorization/current-user';
import { Public, RequirePermission } from '@/core/authorization/route-access';
import { RateLimit } from '@/core/rate-limit/rate-limit.decorator';

import {
  PasswordForgotDto,
  PasswordResendDto,
  PasswordResetDto,
  resetRef,
} from './dto/password-reset.dto';
import { PasswordResetService } from './password-reset.service';

/** Issue #25, D97: forgot password. Every answer is the same for real and unknown accounts. */
@ApiTags('auth')
@Controller('auth/password')
export class PasswordResetController {
  constructor(private readonly passwords: PasswordResetService) {}

  @Post('forgot')
  @Public()
  @RateLimit('password_forgot_ip')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Mail a password-reset code or link. Always 202 with a challengeId, whether or not the account exists',
  })
  forgot(@Body() dto: PasswordForgotDto): Promise<Record<string, unknown>> {
    return this.passwords.forgot(dto.email);
  }

  @Post('forgot/resend')
  @Public()
  @RateLimit('password_reset_ip')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Send the reset mail again (at most once per 60 s; extra requests are accepted silently)',
  })
  resend(@Body() dto: PasswordResendDto): Promise<Record<string, unknown>> {
    return this.passwords.resend(dto.challengeId);
  }

  @Post('reset')
  @Public()
  @RateLimit('password_reset_ip')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Set a new password with the code or link. Signs out every session; does not sign in',
  })
  @ApiResponse({
    status: 400,
    description: '`invalid_challenge`, or the password policy',
  })
  async reset(@Body() dto: PasswordResetDto): Promise<void> {
    await this.passwords.reset(resetRef(dto), dto.newPassword);
  }
}

/** Issue #25, D98: an admin makes a user reset their password; the admin never sets one. */
@ApiTags('admin')
@ApiCookieAuth('access_token')
@Controller('admin/users/:userId')
export class AdminPasswordResetController {
  constructor(private readonly passwords: PasswordResetService) {}

  @Post('password-reset')
  @RequirePermission('users', 'update_any')
  @RateLimit('password_admin_reset_user')
  @HttpCode(202)
  @ApiOperation({
    summary:
      "Make the user's password unusable, sign them out everywhere and mail them a reset",
  })
  @ApiResponse({ status: 404, description: 'No such user' })
  @ApiResponse({ status: 409, description: 'The user is not active' })
  reset(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
  ): Promise<{ emailSent: boolean }> {
    return this.passwords.adminReset(actor, target);
  }
}
