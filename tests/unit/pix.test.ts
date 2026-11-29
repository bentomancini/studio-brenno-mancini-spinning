import { describe, expect, test } from 'vitest';
import { crc16, formatCents, pixPayload, pixText } from '@/lib/pix';
import { billingUpdate, planCreate } from '@/contracts';

describe('Pix BR Code', () => {
  test('matches the Banco Central manual example', () => {
    expect(pixPayload({ key: '123e4567-e12b-12d1-a456-426655440000', name: 'Fulano de Tal', city: 'BRASILIA' }))
      .toBe('00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D');
  });
  test('adds amount and txid, and the trailing CRC validates the payload', () => {
    const payload = pixPayload({ key: 'pix@example.invalid', name: 'João Mancini', city: 'São Paulo', amountCents: 15000, txid: 'SBM1A2B3C4D5E6F' });
    expect(payload).toContain('5406150.00');
    expect(payload).toContain('5912Joao Mancini');
    expect(payload).toContain('6009Sao Paulo');
    expect(payload).toContain('0515SBM1A2B3C4D5E6F');
    expect(crc16(payload.slice(0, -4))).toBe(payload.slice(-4));
  });
  test('limits name and city lengths and strips unsupported characters', () => {
    expect(pixText('Ação & Ritmo Studio Brenno Mancini', 25)).toBe('Acao Ritmo Studio Brenno');
    expect(pixText('  São   José dos Campos ', 15)).toBe('Sao Jose dos Ca');
  });
  test('formats prices in reais', () => {
    expect(formatCents(15000).replace(/\s/g, ' ')).toBe('R$ 150,00');
    expect(formatCents(null)).toBe('A definir');
  });
});

describe('billing contracts', () => {
  test('a plan cannot be activated without a price', () => {
    expect(planCreate.safeParse({ name: 'Mensal', durationDays: 30, active: true }).success).toBe(false);
    expect(planCreate.safeParse({ name: 'Mensal', durationDays: 30, active: true, priceCents: 15000 }).success).toBe(true);
  });
  test('packs need a class count and promotions must be cheaper than the official price', () => {
    expect(planCreate.safeParse({ name: '5 aulas', kind: 'credits', durationDays: 30, priceCents: 27990 }).success).toBe(false);
    expect(planCreate.safeParse({ name: '5 aulas', kind: 'credits', classCredits: 5, durationDays: 30, priceCents: 27990, promoPriceCents: 13995, promoEndsAt: '2026-12-31T23:59:59Z' }).success).toBe(true);
    expect(planCreate.safeParse({ name: 'Mensal', kind: 'period', classCredits: 5, durationDays: 30 }).success).toBe(false);
    expect(planCreate.safeParse({ name: '5 aulas', kind: 'credits', classCredits: 5, durationDays: 30, priceCents: 27990, promoPriceCents: 30000 }).success).toBe(false);
  });
  test('the Pix receiver needs key, name and city together, with a valid key type', () => {
    const base = { pixName: 'Recebedor', pixCity: 'Sao Paulo', requirePlan: false };
    expect(billingUpdate.safeParse({ ...base, pixKey: '12345678901' }).success).toBe(true);
    expect(billingUpdate.safeParse({ ...base, pixKey: '+5511999998888' }).success).toBe(true);
    expect(billingUpdate.safeParse({ ...base, pixKey: 'chave invalida' }).success).toBe(false);
    expect(billingUpdate.safeParse({ ...base, pixKey: null }).success).toBe(false);
    expect(billingUpdate.safeParse({ pixKey: null, pixName: null, pixCity: null, requirePlan: false }).success).toBe(true);
  });
});
