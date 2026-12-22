import { describe, expect, test } from 'vitest';
import { bikeRows } from '@/lib/ui/bike-layout';

describe('studio room layout (4-3-4)', () => {
  test('11 bikes become rows of 4, 3 and 4, in number order', () => {
    const bikes = Array.from({ length: 11 }, (_, i) => i + 1);
    expect(bikeRows(bikes)).toEqual([[1, 2, 3, 4], [5, 6, 7], [8, 9, 10, 11]]);
  });

  test('any other count falls back to the plain grid', () => {
    expect(bikeRows([1, 2, 3])).toBeNull();
    expect(bikeRows(Array.from({ length: 15 }, (_, i) => i))).toBeNull();
  });
});
