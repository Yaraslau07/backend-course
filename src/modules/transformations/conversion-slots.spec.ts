import { ConversionSlots } from './conversion-slots';

const A = 'user-a';
const B = 'user-b';
const C = 'user-c';

describe('ConversionSlots (issue #24, D102, D104)', () => {
  it('hands out exactly `capacity` slots, then refuses with busy', () => {
    const slots = new ConversionSlots(2, 5);
    expect(slots.check(A)).toBeNull();
    expect(typeof slots.take(A)).toBe('function');
    expect(typeof slots.take(B)).toBe('function');
    expect(slots.check(C)).toBe('busy');
    expect(slots.take(C)).toBe('busy');
  });

  it('a released slot can be taken again', () => {
    const slots = new ConversionSlots(1, 1);
    const release = slots.take(A);
    expect(slots.take(B)).toBe('busy');
    if (typeof release === 'function') release();
    expect(slots.check(B)).toBeNull();
    expect(typeof slots.take(B)).toBe('function');
  });

  it('releasing twice gives back only one slot', () => {
    const slots = new ConversionSlots(2, 5);
    const first = slots.take(A);
    slots.take(B);
    if (typeof first === 'function') {
      first();
      first();
    }
    expect(typeof slots.take(C)).toBe('function');
    expect(slots.take(C)).toBe('busy');
  });

  it('a refusal takes nothing', () => {
    const slots = new ConversionSlots(1, 1);
    const release = slots.take(A);
    expect(slots.take(B)).toBe('busy');
    expect(slots.take(A)).toBe('user_busy');
    if (typeof release === 'function') release();
    expect(typeof slots.take(B)).toBe('function');
  });

  describe('per user (D104)', () => {
    it('one user gets at most `perUser` slots, others still get theirs', () => {
      const slots = new ConversionSlots(4, 2);
      expect(typeof slots.take(A)).toBe('function');
      expect(typeof slots.take(A)).toBe('function');
      expect(slots.check(A)).toBe('user_busy');
      expect(slots.take(A)).toBe('user_busy');
      expect(slots.check(B)).toBeNull();
      expect(typeof slots.take(B)).toBe('function');
    });

    it("the user's own limit is reported before a full pool", () => {
      const slots = new ConversionSlots(1, 1);
      slots.take(A);
      expect(slots.check(A)).toBe('user_busy');
      expect(slots.check(B)).toBe('busy');
    });

    it("a release gives the slot back to that user's count too", () => {
      const slots = new ConversionSlots(4, 1);
      const release = slots.take(A);
      expect(slots.take(A)).toBe('user_busy');
      if (typeof release === 'function') {
        release();
        release();
      }
      expect(typeof slots.take(A)).toBe('function');
      expect(slots.take(A)).toBe('user_busy');
    });
  });
});
