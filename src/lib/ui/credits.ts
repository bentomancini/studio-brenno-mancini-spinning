import type { StudentBillingDTO } from '@/contracts';

/**
 * How many classes end on the first date (creditsExpireAt), when the others last longer: two packs, or a pack and
 * classes received from someone. null when all of them end together, and "para usar até" is true for every class.
 */
export function endingFirst({ membership, payments }: Pick<StudentBillingDTO, 'membership' | 'payments'>, now = Date.now()): number | null {
  if (!membership.creditsExpireAt) return null;
  const groups = [
    ...payments.filter(item => item.status === 'paid' && item.kind === 'credits').map(item => ({ left: item.creditsLeft ?? 0, end: Date.parse(item.expiresAt ?? '') })),
    ...(membership.shared?.received ?? []).map(item => ({ left: item.left, end: Date.parse(item.expiresAt) })),
  ].filter(item => item.left > 0 && item.end > now);
  // Something is missing from the lists: better the general sentence than a wrong number.
  if (groups.reduce((sum, item) => sum + item.left, 0) !== membership.credits) return null;
  const first = Date.parse(membership.creditsExpireAt); const count = groups.filter(item => item.end === first).reduce((sum, item) => sum + item.left, 0);
  return count > 0 && count < membership.credits ? count : null;
}