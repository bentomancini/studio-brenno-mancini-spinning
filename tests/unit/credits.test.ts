import { expect, test } from 'vitest';
import type { StudentBillingDTO } from '@/contracts';
import { endingFirst } from '@/lib/ui/credits';

const now = Date.parse('2026-12-30T12:00:00Z'); const soon = '2027-01-09T12:00:00+00:00'; const late = '2027-03-30T12:00:00+00:00';
const billing = (credits: number, end: string | null, packs: [number, string, string?][], received: [number, string][] = []) => ({
  membership: { credits, creditsExpireAt: end, shared: { given: [], received: received.map(([left, expiresAt]) => ({ left, expiresAt })) } },
  payments: packs.map(([creditsLeft, expiresAt, status = 'paid']) => ({ kind: 'credits', status, creditsLeft, expiresAt })),
}) as unknown as Pick<StudentBillingDTO, 'membership' | 'payments'>;

test('counts the classes that end first only when the others last longer', () => {
  expect(endingFirst(billing(36, soon, [[20, soon], [16, late]]), now)).toBe(20); // Two packs.
  expect(endingFirst(billing(7, soon, [[5, soon]], [[2, late]]), now)).toBe(5); // A pack and received classes.
  expect(endingFirst(billing(3, soon, [], [[1, soon], [2, late]]), now)).toBe(1); // Received from two people.
  expect(endingFirst(billing(20, late, [[20, late]]), now)).toBeNull(); expect(endingFirst(billing(8, soon, [[5, soon], [3, soon]]), now)).toBeNull(); // Everything ends together.
  // Used up, expired, undone and pending packs do not count.
  expect(endingFirst(billing(16, late, [[0, soon], [4, '2026-12-01T12:00:00Z'], [20, soon, 'voided'], [16, late]]), now)).toBeNull();
  expect(endingFirst(billing(0, null, []), now)).toBeNull(); expect(endingFirst(billing(9, soon, [[5, soon]]), now)).toBeNull(); // The lists do not add up.
});