import { isEmail } from 'class-validator';

import { AppException } from '@/core/errors/app.exception';
import { meetsPasswordPolicy } from '@/modules/auth/dto/password-policy';
import { stepUpPassword } from '@/modules/auth/step-up';
import {
  parseToken,
  isChallengeId,
} from '@/modules/challenges/challenge-secrets';

/**
 * What PATCH may change. No `email`: an address changes only through the owner's password and a
 * confirmed challenge, never by a direct write, an admin's included (issue #27, D85).
 */
export interface ProfilePatch {
  displayName?: string | null;
  status?: 'active' | 'blocked';
}

function bad(): never {
  throw new AppException('bad_request');
}
export function objectInput(
  raw: unknown,
  fields: string[],
): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) bad();
  const value = raw as Record<string, unknown>;
  if (
    !Object.keys(value).length ||
    Object.keys(value).some((k) => !fields.includes(k))
  )
    bad();
  return value;
}
export function patchFields(raw: unknown): Record<string, unknown> {
  return objectInput(raw, ['displayName', 'status']);
}
export function normalizedEmail(value: unknown): string {
  if (typeof value !== 'string') bad();
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !isEmail(email)) bad();
  return email;
}
export function normalizePatch(raw: Record<string, unknown>): ProfilePatch {
  const result: ProfilePatch = {};
  if (Object.hasOwn(raw, 'displayName')) {
    if (raw.displayName === null) result.displayName = null;
    else {
      if (typeof raw.displayName !== 'string') bad();
      const name = raw.displayName.trim().normalize('NFC');
      if (
        [...name].length < 1 ||
        [...name].length > 80 ||
        [...name].some(
          (c) =>
            c.codePointAt(0)! < 32 ||
            (c.codePointAt(0)! >= 127 && c.codePointAt(0)! <= 159),
        )
      )
        bad();
      result.displayName = name;
    }
  }
  if (Object.hasOwn(raw, 'status')) {
    if (raw.status !== 'active' && raw.status !== 'blocked') bad();
    result.status = raw.status;
  }
  return result;
}
/** `{ newEmail, password }`, both required (issue #27, D84). */
export function emailChangeInput(raw: unknown): {
  newEmail: string;
  password: string;
} {
  const input = objectInput(raw, ['newEmail', 'password']);
  if (Object.keys(input).length !== 2) bad();
  return {
    newEmail: normalizedEmail(input.newEmail),
    password: stepUpPassword(input.password),
  };
}
/**
 * `{ currentPassword, newPassword }`, both required (issue #25, D96). The new one meets the
 * registration policy; neither is trimmed (D40).
 */
export function passwordChangeInput(raw: unknown): {
  currentPassword: string;
  newPassword: string;
} {
  const input = objectInput(raw, ['currentPassword', 'newPassword']);
  if (
    Object.keys(input).length !== 2 ||
    !meetsPasswordPolicy(input.newPassword)
  )
    bad();
  return {
    currentPassword: stepUpPassword(input.currentPassword),
    newPassword: input.newPassword,
  };
}
export function challengeInput(
  raw: unknown,
  resend = false,
  scenario: 'email_change' | 'deletion' = 'email_change',
): { challengeId: string; code?: string } | { token: string } {
  const input = objectInput(
    raw,
    resend ? ['challengeId'] : ['challengeId', 'code', 'token'],
  );
  if (
    !resend &&
    Object.keys(input).length === 1 &&
    typeof input.token === 'string' &&
    input.token.length <= 200 &&
    parseToken(scenario, input.token)
  )
    return { token: input.token };
  if (
    typeof input.challengeId !== 'string' ||
    !isChallengeId(input.challengeId)
  )
    bad();
  if (resend && Object.keys(input).length === 1)
    return { challengeId: input.challengeId };
  if (
    !resend &&
    Object.keys(input).length === 2 &&
    typeof input.code === 'string' &&
    input.code.length === 6 &&
    !/[^0-9]/.test(input.code)
  )
    return { challengeId: input.challengeId, code: input.code };
  return bad();
}
