import { getRouteRateLimits } from '@/core/rate-limit/rate-limit.decorator';
import { ImageConversionController } from '@/modules/image-conversion/image-conversion.controller';
import { TextConversionController } from '@/modules/text-conversion/text-conversion.controller';

describe('conversion routes (issue #24, D101)', () => {
  it.each([
    ['text', TextConversionController.prototype],
    ['image', ImageConversionController.prototype],
  ])(
    '%s conversions share the per-user and per-IP budgets',
    (_name, controller) => {
      expect(getRouteRateLimits(controller.convert)).toEqual({
        user: ['conversion_user'],
        ip: ['conversion_ip'],
      });
    },
  );

  it.each([
    ['text', TextConversionController.prototype],
    ['image', ImageConversionController.prototype],
  ])('the %s formats list is not limited', (_name, controller) => {
    expect(getRouteRateLimits(controller.formats)).toEqual({
      user: [],
      ip: [],
    });
  });
});
