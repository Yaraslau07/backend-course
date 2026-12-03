import { Module } from '@nestjs/common';

import { ChallengesModule } from '@/modules/challenges/challenges.module';
import { ErasureModule } from '@/modules/erasure/erasure.module';
import { RbacModule } from '@/modules/rbac/rbac.module';

import { AccessAuthenticator } from './access-authenticator';
import { AuthCookies } from './auth-cookies';
import { AuthSessionRetention } from './auth-session-retention';
import { AuthSessions } from './auth-sessions';
import { AuthSessionsEraser } from './auth-sessions-eraser';
import { LoginController } from './login.controller';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher';
import {
  AdminPasswordResetController,
  PasswordResetController,
} from './password-reset.controller';
import { PasswordResetService } from './password-reset.service';
import { PasswordWriter } from './password-writer';
import { RegistrationController } from './registration.controller';
import { RegistrationService } from './registration.service';
import { SessionService } from './session.service';
import { StepUpAuth } from './step-up';
import { TokenService } from './tokens/token.service';

@Module({
  imports: [ChallengesModule, ErasureModule, RbacModule],
  controllers: [
    RegistrationController,
    LoginController,
    PasswordResetController,
    AdminPasswordResetController,
  ],
  providers: [
    PasswordHasher,
    RegistrationService,
    TokenService,
    AuthCookies,
    AccessAuthenticator,
    LoginService,
    SessionService,
    StepUpAuth,
    AuthSessions,
    AuthSessionRetention,
    AuthSessionsEraser,
    PasswordWriter,
    PasswordResetService,
  ],
  // The route guard (core/authorization) runs the access check on every protected route.
  // Users: step-up before email change and deletion, and a new pair after an email change (#27).
  exports: [
    PasswordHasher,
    AccessAuthenticator,
    AuthCookies,
    StepUpAuth,
    TokenService,
    AuthSessions,
    PasswordWriter,
  ],
})
export class AuthModule {}
