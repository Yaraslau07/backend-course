import { Module } from '@nestjs/common';

import { ChallengesModule } from '@/modules/challenges/challenges.module';
import { RbacModule } from '@/modules/rbac/rbac.module';

import { AccessAuthenticator } from './access-authenticator';
import { AuthCookies } from './auth-cookies';
import { LoginController } from './login.controller';
import { LoginService } from './login.service';
import { PasswordHasher } from './password-hasher';
import { RegistrationController } from './registration.controller';
import { RegistrationService } from './registration.service';
import { SessionService } from './session.service';
import { StepUpAuth } from './step-up';
import { TokenService } from './tokens/token.service';

@Module({
  imports: [ChallengesModule, RbacModule],
  controllers: [RegistrationController, LoginController],
  providers: [
    PasswordHasher,
    RegistrationService,
    TokenService,
    AuthCookies,
    AccessAuthenticator,
    LoginService,
    SessionService,
    StepUpAuth,
  ],
  // The route guard (core/authorization) runs the access check on every protected route.
  // Users: step-up before email change and deletion, and a new pair after an email change (#27).
  exports: [
    PasswordHasher,
    AccessAuthenticator,
    AuthCookies,
    StepUpAuth,
    TokenService,
  ],
})
export class AuthModule {}
