import { AppException } from '@/core/errors/app.exception';
import { duplicateJsonKey } from '@/core/app/json-keys';

import {
  patchFields,
  normalizePatch,
  emailChangeInput,
  challengeInput,
} from './update-input';

describe('C13 update inputs', () => {
  it('accepts only a nonempty whitelist and rejects null/unknown fields', () => {
    for (const input of [
      null,
      [],
      {},
      { password: 'x' },
      { id: 'x' },
      { photoUrl: null },
      { roles: [] },
      // Issue #27 (D85): an email only changes through the owner's confirmed challenge.
      { email: 'new@example.com' },
      { displayName: null, email: 'new@example.com' },
    ]) {
      expect(() => patchFields(input)).toThrow(AppException);
    }
    expect(patchFields({ displayName: null })).toEqual({ displayName: null });
  });
  it('normalizes names, preserves explicit null and never yields an email', () => {
    expect(
      normalizePatch({
        displayName: '  E\u0301va  ',
        status: 'blocked',
      }),
    ).toEqual({
      displayName: 'Éva',
      status: 'blocked',
    });
    expect(normalizePatch({ email: 'x@example.com' })).not.toHaveProperty(
      'email',
    );
    expect(normalizePatch({ displayName: null })).toEqual({
      displayName: null,
    });
    expect(
      normalizePatch({ displayName: '😀'.repeat(80) }).displayName,
    ).toHaveLength(160);
  });
  it.each([
    { displayName: '' },
    { displayName: '  ' },
    { displayName: 1 },
    { displayName: 'a\u0000' },
    { displayName: 'a\u009f' },
    { displayName: 'a'.repeat(81) },
    { status: null },
    { status: 'deleted' },
    { status: 'pending' },
  ])('rejects invalid values %j', (input) => {
    expect(() => normalizePatch(input)).toThrow(AppException);
  });
  it('requires the new address and the current password, kept exactly as sent', () => {
    expect(
      emailChangeInput({
        newEmail: ' NEW+Tag@Example.com ',
        password: ' pw 1 ',
      }),
    ).toEqual({ newEmail: 'new+tag@example.com', password: ' pw 1 ' });
    for (const raw of [
      { newEmail: 'x@example.com' },
      { password: 'secret 1' },
      { email: 'x@example.com', password: 'secret 1' },
      { newEmail: 'x@example.com', password: 'secret 1', method: 'otp' },
      { newEmail: null, password: 'secret 1' },
      { newEmail: 'x@example.com', password: '' },
      { newEmail: 'x@example.com', password: 1 },
    ])
      expect(() => emailChangeInput(raw)).toThrow(AppException);
  });
  it('requires exactly one valid confirmation variant', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(challengeInput({ challengeId: id, code: '123456' })).toEqual({
      challengeId: id,
      code: '123456',
    });
    expect(challengeInput({ challengeId: id }, true)).toEqual({
      challengeId: id,
    });
    for (const raw of [
      {},
      { challengeId: id },
      { challengeId: id, code: '123456\n' },
      { token: 'invalid' },
      { token: 'x', challengeId: id, code: '123456' },
    ])
      expect(() => challengeInput(raw)).toThrow(AppException);
  });
});

describe('duplicate JSON keys', () => {
  it.each([
    '{"displayName":"one","displayName":"two"}',
    '{"email":1,"\\u0065mail":2}',
    '{"nested":{"x":1,"x":2}}',
  ])('rejects a repeated decoded key in %s', (text) => {
    expect(duplicateJsonKey(text)).toBe(true);
  });
  it.each([
    '{"displayName":"text: \\"quoted\\""}',
    '{"one":{"x":1},"two":{"x":2}}',
    '[{"x":1},{"x":2}]',
    '{"x":"a","y":["x",1]}',
  ])('allows independent objects and string contents in %s', (text) => {
    expect(duplicateJsonKey(text)).toBe(false);
  });
});
