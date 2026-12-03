import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CurrentUserId } from '@/core/authorization/current-user';
import { RequirePermission } from '@/core/authorization/route-access';
import { AppException } from '@/core/errors/app.exception';
import { RateLimit } from '@/core/rate-limit/rate-limit.decorator';
import { AuthCookies } from '@/modules/auth/auth-cookies';
import { UsersUpdateService } from './users-update.service';
import { PHOTO_MAX_BYTES, type PhotoInput } from './photo-normalizer';
import { SafeProfileDto } from './dto/safe-profile.dto';
import { UsersUpdateAuditInterceptor } from './users-update-audit.interceptor';

export async function readPhotoMultipart(
  request: FastifyRequest,
): Promise<PhotoInput> {
  if (!request.isMultipart()) throw new AppException('unsupported_media_type');
  let file: PhotoInput | undefined;
  try {
    for await (const part of request.parts()) {
      if (part.type !== 'file' || part.fieldname !== 'file' || file)
        throw new AppException('bad_request');
      const bytes = await part.toBuffer();
      if (part.file.truncated || bytes.length > PHOTO_MAX_BYTES)
        throw new AppException('payload_too_large');
      file = { bytes, mime: part.mimetype };
    }
    if (!file) throw new AppException('bad_request');
    return file;
  } catch (error: unknown) {
    if (error instanceof AppException) throw error;
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'FST_REQ_FILE_TOO_LARGE'
    )
      throw new AppException('payload_too_large');
    throw new AppException('bad_request');
  }
}

@ApiTags('users')
@ApiCookieAuth('access_token')
@ApiResponse({
  status: 400,
  description: 'Invalid body, path, file or challenge',
})
@ApiResponse({ status: 401, description: 'Invalid session' })
@ApiResponse({
  status: 403,
  description:
    'Permission, ownership or CSRF denied, or a wrong current password (reauthentication_failed)',
})
@ApiResponse({ status: 404, description: 'Target not found after permissions' })
@ApiResponse({
  status: 409,
  description: 'Email conflict, noneditable target or last RBAC manager',
})
@ApiResponse({ status: 429, description: 'Change/email/cooldown limit' })
@ApiResponse({ status: 503, description: 'Dependency unavailable' })
@Controller('users/:userId')
@UseInterceptors(UsersUpdateAuditInterceptor)
export class UsersUpdateController {
  constructor(
    private readonly users: UsersUpdateService,
    private readonly cookies: AuthCookies,
  ) {}
  @Patch()
  @RequirePermission('users', 'update')
  @RateLimit('user_update')
  @ApiOperation({
    summary:
      "Patch displayName, or status with update_any. No email: it changes only through the owner's confirmed email change (#27)",
  })
  @ApiBody({
    schema: {
      type: 'object',
      minProperties: 1,
      maxProperties: 2,
      additionalProperties: false,
      properties: {
        displayName: { type: 'string', nullable: true },
        status: { type: 'string', enum: ['active', 'blocked'] },
      },
    },
  })
  @ApiOkResponse({ type: SafeProfileDto })
  patch(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
  ) {
    return this.users.patch(actor, target, body);
  }
  @Post('email-change')
  @HttpCode(202)
  @RequirePermission('users', 'update')
  @ApiOperation({
    summary:
      'Start an email change to a new address (self only, current password required); the current address is warned',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['newEmail', 'password'],
      additionalProperties: false,
      properties: {
        newEmail: { type: 'string', format: 'email' },
        password: { type: 'string', format: 'password', maxLength: 128 },
      },
    },
  })
  start(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
  ) {
    return this.users.startEmail(actor, target, body);
  }
  @Post('email-change/resend')
  @HttpCode(202)
  @RequirePermission('users', 'update')
  @ApiOperation({ summary: 'Resend an email change (self only)' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['challengeId'],
      additionalProperties: false,
      properties: { challengeId: { type: 'string', format: 'uuid' } },
    },
  })
  resend(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
  ) {
    return this.users.resendEmail(actor, target, body);
  }
  @Post('email-change/confirm')
  @HttpCode(200)
  @RequirePermission('users', 'update')
  @ApiOperation({
    summary:
      'Confirm an email change (self only). Revokes every other session and sets a new cookie pair; the old address is notified',
  })
  @ApiBody({
    schema: {
      oneOf: [
        {
          type: 'object',
          required: ['challengeId', 'code'],
          additionalProperties: false,
          properties: {
            challengeId: { type: 'string', format: 'uuid' },
            code: { type: 'string', pattern: '^[0-9]{6}$' },
          },
        },
        {
          type: 'object',
          required: ['token'],
          additionalProperties: false,
          properties: { token: { type: 'string', maxLength: 200 } },
        },
      ],
    },
  })
  @ApiOkResponse({ type: SafeProfileDto })
  async confirm(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    // The guard's access check named the session (D90); without it the chain didn't run.
    if (!request.authSessionId)
      throw new AppException('authorization_unavailable');
    const { profile, pair } = await this.users.confirmEmail(
      actor,
      target,
      body,
      request.authSessionId,
    );
    // The change bumped the session version, so the cookie this request came with no longer
    // works: replace both, the way login does (D83). Signed before commit, set after.
    this.cookies.set(reply, pair);
    return profile;
  }
  @Post('password')
  @HttpCode(204)
  @RequirePermission('users', 'update')
  @RateLimit('password_change_user')
  @ApiOperation({
    summary:
      'Change your password (self only, current password required). Signs out every other session and sets a new cookie pair',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['currentPassword', 'newPassword'],
      additionalProperties: false,
      properties: {
        currentPassword: { type: 'string', format: 'password', maxLength: 128 },
        newPassword: {
          type: 'string',
          format: 'password',
          minLength: 8,
          maxLength: 128,
          description: 'At least one letter and one digit; nothing is trimmed.',
        },
      },
    },
  })
  async changePassword(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    // The guard's access check named the session (D90); without it the chain didn't run.
    if (!request.authSessionId)
      throw new AppException('authorization_unavailable');
    const pair = await this.users.changePassword(
      actor,
      target,
      body,
      request.authSessionId,
    );
    // The bump ended the cookie this request came with: replace both (D83, D96).
    this.cookies.set(reply, pair);
  }
  @Put('photo')
  @RequirePermission('users', 'update')
  @RateLimit('user_update')
  @ApiOperation({ summary: 'Normalize and replace a profile photo' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      additionalProperties: false,
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiOkResponse({ type: SafeProfileDto })
  @ApiResponse({ status: 413, description: 'File exceeds 5 MiB' })
  @ApiResponse({
    status: 415,
    description: 'Unsupported image type or MIME mismatch',
  })
  upload(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Req() request: FastifyRequest,
  ) {
    return this.users.upload(actor, target, () => readPhotoMultipart(request));
  }
  @Delete('photo')
  @HttpCode(204)
  @RequirePermission('users', 'update')
  @RateLimit('user_update')
  @ApiOperation({
    summary: 'Clear a photo reference and queue reliable deletion',
  })
  clear(
    @CurrentUserId() actor: string,
    @Param('userId') target: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
  ) {
    if (
      body !== undefined ||
      Number(request.headers['content-length'] ?? 0) > 0 ||
      request.headers['transfer-encoding']
    )
      throw new AppException('bad_request');
    return this.users.clearPhoto(actor, target);
  }
}
