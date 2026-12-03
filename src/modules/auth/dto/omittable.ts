import { ValidateIf } from 'class-validator';

/**
 * A field that may be left out, but not sent as `null`. `@IsOptional()` skips validation for
 * `null` too, and the variant checks then read `null` as "sent", so `{ "token": null }` reached
 * the token parser and failed with a 500 (issue #25 review). Here `null` is validated, and fails.
 */
export const Omittable = (): PropertyDecorator =>
  ValidateIf((_: object, value: unknown) => value !== undefined);
