import { ConversionSlots } from './conversion-slots';

describe('ConversionSlots (issue #24, D102)', () => {
  it('hands out exactly `capacity` slots, then refuses', () => {
    const slots = new ConversionSlots(2);
    expect(slots.full).toBe(false);
    expect(slots.take()).not.toBeNull();
    expect(slots.take()).not.toBeNull();
    expect(slots.full).toBe(true);
    expect(slots.take()).toBeNull();
  });

  it('a released slot can be taken again', () => {
    const slots = new ConversionSlots(1);
    const release = slots.take();
    expect(slots.take()).toBeNull();
    release?.();
    expect(slots.full).toBe(false);
    expect(slots.take()).not.toBeNull();
  });

  it('releasing twice gives back only one slot', () => {
    const slots = new ConversionSlots(2);
    const first = slots.take();
    slots.take();
    first?.();
    first?.();
    expect(slots.take()).not.toBeNull();
    expect(slots.take()).toBeNull();
  });

  it('a refusal takes nothing', () => {
    const slots = new ConversionSlots(1);
    const release = slots.take();
    expect(slots.take()).toBeNull();
    expect(slots.take()).toBeNull();
    release?.();
    expect(slots.take()).not.toBeNull();
  });
});
