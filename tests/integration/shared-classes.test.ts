import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Migration 202612290003: classes of the 20-class pack sent to another account.
const MIGRATION = 'supabase/migrations/202612290003_shared_classes.sql';
const db = new TestPostgres(); let admin: Actor; let teacher: string; let owner: Actor; let relative: Actor;
const key = () => randomUUID(); const day = 86400000;
const unrestricted = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
const email = (actor: Actor) => `test-${actor.userId}@example.invalid`;
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].r as Json);
const manual = (action: string, id: string | null, body: unknown, version: number | null = null) =>
  db.as(admin, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), key(), version, admin.userId])).rows[0].r as Json);
const credits = (actor: Actor, action: string, body: unknown, k: string | null = key(), expected: string | null = actor.userId) =>
  db.as(actor, async c => (await c.query('select public.studio_credits($1,$2::jsonb,$3,$4) r', [action, JSON.stringify(body), k, expected])).rows[0].r as Json);
type Shared = { id: string; studentName: string; credits: number; left: number; planName: string };
type Member = { status: string; credits: number; creditsUsedUp: boolean; shared: { given: Shared[]; received: Shared[] } };
const member = async (actor: Actor) => (await billing(actor, 'me.read')).membership as unknown as Member;
const planId = async (name: string) => ((await billing(admin, 'admin.read')).plans as Json[]).find(plan => plan.name === name)!.id as string;
const pack = async (actor: Actor, name = 'Pacote de 20 aulas') => manual('admin.payments.create', null, { studentId: actor.studentId, planId: await planId(name), method: 'pix' });
const share = (from: Actor, payment: Json, to: Actor, n: number, k = key()) => credits(from, 'share', { paymentId: payment.id, email: email(to), credits: n }, k);
const takeBack = (from: Actor, giftId: string) => credits(from, 'take_back', { giftId }, null);
let hours = 0; const bikes: string[] = [];
async function lesson(inDays = 2, capacity = 5) {
  const startsAt = new Date(Date.now() + inDays * day + ++hours * 3600000).toISOString();
  return (await db.command(admin, 'admin.sessions.create', { title: 'TEST dividida', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + 1800000).toISOString(), timezone: 'America/Sao_Paulo', capacity, bikeMode: 'none', bikeIds: bikes, status: 'published' })).id as string;
}
const book = async (actor: Actor, session?: string) => db.command(actor, 'reserve', { sessionId: session ?? await lesson() }, null, key());
const cancel = (actor: Actor, reservation: Json) => db.command(actor, 'cancel', {}, (reservation.reference as Json).reservationId as string, key());
const refused = { outcome: 'rejected', error: { code: 'PLAN_REQUIRED' } };

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin');
  teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST shared classes' })).id as string;
  for (let i = 0; i < 5; i++) bikes.push((await db.command(admin, 'admin.bikes.create', { label: `D-${i}` })).id as string);
  const settings = await db.read(admin, 'admin.settings'); await db.command(admin, 'admin.settings.update', { policies: unrestricted }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'pix@example.invalid', pixName: 'Recebedor Teste', pixCity: 'Holambra', requirePlan: true }, current.version as number);
});
afterAll(async () => { await db.stop(); });
beforeEach(async () => { owner = await db.actor('student', { full_name: 'Ana Paula Souza' }); relative = await db.actor('student', { full_name: 'Maria Souza' }); });

describe('sending classes', () => {
  test('the classes leave the balance of who bought and the other person books alone', async () => {
    const payment = await pack(owner); expect(payment).toMatchObject({ shareable: true, creditsShared: 0, creditsLeft: 20 });
    expect(await book(relative)).toMatchObject(refused);
    expect(await share(owner, payment, relative, 3)).toEqual({ studentName: 'Maria S.', credits: 3, notified: true });
    expect(await member(owner)).toMatchObject({ credits: 17, shared: { given: [{ studentName: 'Maria S.', credits: 3, left: 3, planName: 'Pacote de 20 aulas' }], received: [] } });
    expect(await member(relative)).toMatchObject({ status: 'active', credits: 3, shared: { given: [], received: [{ studentName: 'Ana S.', credits: 3, left: 3 }] } });
    expect((await book(relative)).outcome).toBe('applied');
    expect(await member(relative)).toMatchObject({ credits: 2, shared: { received: [{ credits: 3, left: 2 }] } });
    // Who bought keeps the 17: the class came out of what was sent.
    expect(await member(owner)).toMatchObject({ credits: 17, shared: { given: [{ credits: 3, left: 2 }] } });
    expect((await book(owner)).outcome).toBe('applied'); expect((await member(owner)).credits).toBe(16);
    expect(((await billing(owner, 'me.read')).payments as Json[])[0]).toMatchObject({ creditsLeft: 16, creditsShared: 3 });
  });

  test('only what was sent can be used, and a class cancelled in time goes back to who had it', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 1);
    const first = await book(relative); expect(first.outcome).toBe('applied'); expect(await book(relative)).toMatchObject(refused);
    expect(await member(relative)).toMatchObject({ status: 'none', credits: 0 });
    await cancel(relative, first); expect((await member(relative)).credits).toBe(1); expect((await member(owner)).credits).toBe(19);
    expect((await book(relative)).outcome).toBe('applied');
  });

  test('sending again to the same person adds up; several people share one pack', async () => {
    const payment = await pack(owner); const third = await db.actor('student', { full_name: 'Zé' });
    await share(owner, payment, relative, 2); await share(owner, payment, relative, 3); await share(owner, payment, third, 15);
    expect(await member(owner)).toMatchObject({ status: 'expired', credits: 0, creditsUsedUp: true, shared: { given: [{ credits: 5 }, { studentName: 'Zé', credits: 15 }] } });
    await expect(share(owner, payment, third, 1)).rejects.toMatchObject({ code: 'PT409', message: 'NOT_ENOUGH_CLASSES' });
    expect(await book(owner)).toMatchObject(refused);
  });

  test('the same request twice sends the classes once', async () => {
    const payment = await pack(owner); const same = key();
    const answers = await Promise.all([share(owner, payment, relative, 4, same), share(owner, payment, relative, 4, same)]);
    expect(answers).toEqual([{ studentName: 'Maria S.', credits: 4, notified: true }, { studentName: 'Maria S.', credits: 4, notified: true }]);
    expect((await member(owner)).credits).toBe(16); expect((await member(relative)).credits).toBe(4);
  });

  test('received classes are not a purchase: the first-purchase discount stays', async () => {
    await share(owner, await pack(owner), relative, 2);
    const single = ((await billing(relative, 'me.read')).plans as Json[]).find(plan => plan.name === 'Aula avulsa')!;
    expect(single).toMatchObject({ firstPurchase: true, effectivePriceCents: 3250 });
  });

  test('the class that ends first is used first, own or received', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); await pack(relative, 'Pacote de 5 aulas');
    expect((await member(relative)).credits).toBe(7); await book(relative); // The pack of 5 is worth 30 days; the received classes, 90.
    expect(await member(relative)).toMatchObject({ credits: 6, shared: { received: [{ left: 2 }] } });
    await book(relative, await lesson(40)); expect(await member(relative)).toMatchObject({ credits: 5, shared: { received: [{ left: 1 }] } });
  });

  test('an unlimited plan does not spend received classes', async () => {
    await share(owner, await pack(owner), relative, 1); await pack(relative, 'Mensal ilimitado');
    expect((await book(relative)).outcome).toBe('applied'); expect((await member(relative)).shared.received[0].left).toBe(1);
  });

  test('received classes end with the pack', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2);
    expect(await book(relative, await lesson(95))).toMatchObject(refused);
    await db.rows("update app_private.plan_payments set starts_at=now()-interval '91 days', expires_at=now()-interval '1 minute' where id=$1", [payment.id]);
    expect(await member(relative)).toMatchObject({ status: 'none', credits: 0, shared: { received: [] } }); expect(await book(relative)).toMatchObject(refused);
    await expect(share(owner, payment, relative, 1)).rejects.toMatchObject({ code: 'PT409', message: 'PACK_NOT_SHAREABLE' });
  });
});

describe('taking back', () => {
  test('only what was not used comes back; booked classes stay valid', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 3); const booked = await book(relative);
    const gift = (await member(owner)).shared.given[0].id;
    expect(await takeBack(owner, gift)).toEqual({ studentName: 'Maria S.', credits: 2 });
    expect(await member(owner)).toMatchObject({ credits: 19, shared: { given: [{ credits: 1, left: 0 }] } });
    expect((await member(relative)).credits).toBe(0); expect(await book(relative)).toMatchObject(refused);
    expect(await takeBack(owner, gift)).toMatchObject({ credits: 0 }); expect((await member(owner)).credits).toBe(19);
    // The booked class is cancelled later: it is with the relative again, and can be taken back too.
    await cancel(relative, booked); expect((await member(relative)).credits).toBe(1);
    expect(await takeBack(owner, gift)).toMatchObject({ credits: 1 }); expect(await member(owner)).toMatchObject({ credits: 20, shared: { given: [] } });
    await share(owner, payment, relative, 1); expect((await member(relative)).credits).toBe(1);
  });

  test('booking and taking back at the same time: one of them wins, never both', async () => {
    for (let round = 0; round < 25; round++) {
      const buyer = await db.actor(); const guest = await db.actor(); const payment = await pack(buyer); await share(buyer, payment, guest, 1);
      const gift = (await member(buyer)).shared.given[0].id; const session = await lesson();
      const [booking, back] = await Promise.all([book(guest, session).catch((error: Error) => ({ outcome: 'aborted', error })), takeBack(buyer, gift)]);
      const booked = booking.outcome === 'applied';
      expect(back.credits, `round ${round}: ${booking.outcome}`).toBe(booked ? 0 : 1);
      if (booking.outcome === 'aborted') expect((booking as { error: Json }).error).toMatchObject({ code: 'PT409', message: 'PLAN_REQUIRED' });
      expect((await member(buyer)).credits).toBe(booked ? 19 : 20); expect((await member(guest)).credits).toBe(0);
      const free = await db.rows<{ n: number }>("select count(*)::int n from app_private.reservations r where r.session_id=$1 and r.status='confirmed' and not exists (select 1 from app_private.credit_uses u where u.reservation_id=r.id)", [session]);
      expect(free[0].n).toBe(0);
    }
  });

  test('a booking already past the check waits for the take-back and is refused', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 1); const gift = (await member(owner)).shared.given[0].id; const session = await lesson();
    // Holds the class so that the booking stops right after locking the student; then the take-back commits first.
    const release = await db.holdSession(session); const booking = book(relative, session); await db.waitForLocks(1);
    expect(await takeBack(owner, gift)).toMatchObject({ credits: 1 }); await release();
    expect(await booking).toMatchObject(refused); expect((await member(owner)).credits).toBe(20);
  });
});

describe('what is not allowed', () => {
  test('only the pack of 20', async () => {
    for (const name of ['Aula avulsa', 'Pacote de 5 aulas', 'Pacote de 10 aulas', 'Mensal ilimitado']) {
      const buyer = await db.actor(); const payment = await pack(buyer, name); expect(payment.shareable, name).toBe(false);
      await expect(share(buyer, payment, relative, 1), name).rejects.toMatchObject({ code: 'PT409', message: 'PACK_NOT_SHAREABLE' });
    }
    // An order that was not paid yet.
    const order = await billing(owner, 'me.checkout', null, { planId: await planId('Pacote de 20 aulas') });
    await expect(share(owner, order, relative, 1)).rejects.toMatchObject({ code: 'PT409', message: 'PACK_NOT_SHAREABLE' });
  });

  test('received classes cannot be sent on', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); const third = await db.actor();
    await expect(share(relative, payment, third, 1)).rejects.toMatchObject({ code: 'PT404', message: 'NOT_FOUND' });
    const gift = (await member(relative)).shared.received[0].id;
    await expect(takeBack(relative, gift)).rejects.toMatchObject({ code: 'PT404', message: 'NOT_FOUND' });
    await expect(takeBack(third, gift)).rejects.toMatchObject({ code: 'PT404', message: 'NOT_FOUND' });
  });

  test('the other person needs an active account of their own', async () => {
    const payment = await pack(owner); const to = (value: string) => credits(owner, 'share', { paymentId: payment.id, email: value, credits: 1 });
    await expect(to('ninguem@example.invalid')).rejects.toMatchObject({ code: 'PT404', message: 'RECIPIENT_NOT_FOUND' });
    await expect(to(email(owner))).rejects.toMatchObject({ code: 'PT409', message: 'RECIPIENT_IS_SELF' });
    // A student registered by the Studio, without an account.
    await db.command(admin, 'admin.students.create', { fullName: 'Sem Conta', contactEmail: 'sem-conta@example.invalid' });
    await expect(to('sem-conta@example.invalid')).rejects.toMatchObject({ message: 'RECIPIENT_NOT_FOUND' });
    // Signed up, but never confirmed the e-mail and entered.
    await db.rows('insert into auth.users(id,email) values($1,$2)', [randomUUID(), 'nao-confirmou@example.invalid']);
    await expect(to('nao-confirmou@example.invalid')).rejects.toMatchObject({ message: 'RECIPIENT_NOT_FOUND' });
    const file = await db.read(admin, 'admin.students', relative.studentId); await db.command(admin, 'admin.students.archive', {}, relative.studentId, null, file.version as number);
    await expect(to(email(relative))).rejects.toMatchObject({ message: 'RECIPIENT_NOT_FOUND' });
    const other = await db.actor(); expect(await to(` ${email(other).toUpperCase()} `)).toMatchObject({ credits: 1 });
  });

  test('malformed requests and other accounts are refused', async () => {
    const payment = await pack(owner); const body = { paymentId: payment.id, email: email(relative), credits: 1 };
    for (const n of [0, -1, 501, '1', null]) await expect(credits(owner, 'share', { ...body, credits: n })).rejects.toMatchObject({ code: 'PT422' });
    await expect(credits(owner, 'share', { ...body, extra: 1 })).rejects.toMatchObject({ code: 'PT422' });
    await expect(credits(owner, 'share', body, null)).rejects.toMatchObject({ code: 'PT422', message: 'IDEMPOTENCY_KEY_REQUIRED' });
    await expect(credits(owner, 'share', body, key(), relative.userId)).rejects.toMatchObject({ code: 'PT409', message: 'ACTOR_CHANGED' });
    await expect(credits(relative, 'share', body)).rejects.toMatchObject({ code: 'PT404', message: 'NOT_FOUND' });
    await expect(credits(owner, 'other', {})).rejects.toMatchObject({ code: 'PT404' });
    await expect(db.as(null, c => c.query('select public.studio_credits($1)', ['share']), 'anon')).rejects.toMatchObject({ code: '42501' });
    await expect(db.as(owner, c => c.query('select * from app_private.credit_gifts'))).rejects.toMatchObject({ code: '42501' });
    expect((await member(owner)).credits).toBe(20);
  });

  test('more people than classes at the same time: the pack never goes below zero', async () => {
    const payment = await pack(owner); const guests = await Promise.all(Array.from({ length: 6 }, () => db.actor()));
    const results = await Promise.allSettled(guests.map(guest => share(owner, payment, guest, 6)));
    expect(results.filter(item => item.status === 'fulfilled')).toHaveLength(3); expect((await member(owner)).credits).toBe(2);
    const mixed = await Promise.allSettled([share(owner, payment, guests[0], 2), book(owner), book(owner)]);
    expect(mixed.every(item => item.status === 'fulfilled' || (item.reason as Json).message === 'NOT_ENOUGH_CLASSES')).toBe(true);
    expect((await member(owner)).credits).toBe(0);
  });
});

describe('the notice to who receives', () => {
  type Item = { id: string; kind: string; emailPending: boolean; recipient: { name: string; email: string | null }; received: { from: string; credits: number } | null; payment: { expiresAt: string } | null };
  const claim = async (kinds = ['classes_received']) => db.as(null, async c => (await c.query("select public.studio_notifications_dispatch('claim',$1::jsonb) r", [JSON.stringify({ limit: 50, kinds })])).rows[0].r.items as Item[], 'service_role');
  /** Everything waiting to leave, only what goes to this person. */
  const inbox = async (actor: Actor) => { const all: Item[] = []; for (;;) { const items = await claim(); if (!items.length) return all.filter(item => item.recipient.email === email(actor)); all.push(...items); } };

  test('says who sent and how many, once per sending, and never to who sent', async () => {
    const payment = await pack(owner); const same = key(); await share(owner, payment, relative, 3, same); await share(owner, payment, relative, 3, same);
    expect((await claim(['class_reminder', 'payment_confirmed'])).filter(item => item.kind === 'classes_received')).toEqual([]);
    const sent = await inbox(relative); expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'classes_received', emailPending: true, recipient: { name: 'Maria Souza' }, received: { from: 'Ana S.', credits: 3 }, payment: { id: payment.id } });
    expect(await inbox(owner)).toEqual([]); await share(owner, payment, relative, 1); expect((await inbox(relative)).map(item => item.received!.credits)).toEqual([1]);
  });

  test('is a transactional notice: it leaves even with the reminders off', async () => {
    await db.rows('update app_private.profiles set email_reminders=false where id=$1', [relative.userId]);
    await share(owner, await pack(owner), relative, 1); expect(await inbox(relative)).toHaveLength(1);
  });

  test('is not sent when the classes were taken back or the pack was undone before', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); await takeBack(owner, (await member(owner)).shared.given[0].id); expect(await inbox(relative)).toEqual([]);
    await share(owner, payment, relative, 2); await manual('admin.payments.void', payment.id as string, { reason: 'devolvido' }, payment.version as number); expect(await inbox(relative)).toEqual([]);
  });

  test('sending and taking back over and over does not fill anybody\'s mailbox', async () => {
    const payment = await pack(owner); const answers: unknown[] = [];
    for (let i = 0; i < 12; i++) { answers.push((await share(owner, payment, relative, 1)).notified); if (i < 11) await takeBack(owner, (await member(owner)).shared.given[0].id); }
    expect(answers).toEqual([...Array(10).fill(true), false, false]); expect(await inbox(relative)).toHaveLength(10); expect((await member(relative)).credits).toBe(1);
  });
});

describe('several people at the same time', () => {
  test('two packs: the one that ends first is used first, and each keeps its own people', async () => {
    const first = await pack(owner); const second = await pack(owner); await db.rows("update app_private.plan_payments set expires_at=now()+interval '10 days' where id=$1", [first.id]);
    await share(owner, second, relative, 1); await share(owner, first, relative, 1); await book(relative);
    expect((await member(relative)).shared.received.map(item => [item.credits, item.left])).toEqual([[1, 0], [1, 1]]); // Ordered by the end of the pack.
    expect(await book(relative, await lesson(12))).toMatchObject({ outcome: 'applied' }); expect(await member(relative)).toMatchObject({ credits: 0 }); expect((await member(owner)).credits).toBe(38);
  });

  test('two relatives sending to each other, booking and taking back at once: nobody waits forever and the sum is right', async () => {
    const mine = await pack(owner); const theirs = await pack(relative); await share(owner, mine, relative, 5); await share(relative, theirs, owner, 5);
    for (let round = 0; round < 12; round++) {
      const gifts = [(await member(owner)).shared.given[0]?.id, (await member(relative)).shared.given[0]?.id];
      const results = await Promise.allSettled([share(owner, mine, relative, 1), share(relative, theirs, owner, 1), book(owner), book(relative), takeBack(owner, gifts[0]), takeBack(relative, gifts[1])]);
      for (const item of results) if (item.status === 'rejected') expect(item.reason, `round ${round}`).toMatchObject({ code: 'PT409' });
      await share(owner, mine, relative, 1).catch(() => {}); await share(relative, theirs, owner, 1).catch(() => {});
    }
    const booked = (await db.rows<{ n: number }>("select count(*)::int n from app_private.reservations where student_id=any($1) and status='confirmed'", [[owner.studentId, relative.studentId]]))[0].n;
    const uses = (await db.rows<{ n: number }>('select count(*)::int n from app_private.credit_uses u join app_private.reservations r on r.id=u.reservation_id where r.student_id=any($1)', [[owner.studentId, relative.studentId]]))[0].n;
    expect(uses).toBe(booked); expect((await member(owner)).credits + (await member(relative)).credits).toBe(40 - booked); expect(booked).toBeGreaterThan(12);
  });

  test('ten bookings at once with three received classes: three are accepted', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 3); const sessions: string[] = []; for (let i = 0; i < 10; i++) sessions.push(await lesson());
    const results = await Promise.all(sessions.map(session => book(relative, session))); expect(results.filter(item => item.outcome === 'applied')).toHaveLength(3); expect(await member(relative)).toMatchObject({ credits: 0 });
  });

  test('the Studio archives who received: the classes can be taken back, and coming back does not create any', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); const file = await db.read(admin, 'admin.students', relative.studentId); await db.command(admin, 'admin.students.archive', {}, relative.studentId, null, file.version as number);
    const gift = (await member(owner)).shared.given[0]; expect(gift).toMatchObject({ studentName: 'Maria S.', left: 2 }); expect(await takeBack(owner, gift.id)).toMatchObject({ credits: 2 }); expect((await member(owner)).credits).toBe(20);
  });
});

describe('admin', () => {  test('sees who shares with whom, and undoing the pack takes the classes from everybody', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); const booked = await book(relative);
    const list = await billing(admin, 'admin.memberships') as unknown as { studentId: string; membership: Member }[]; const row = (actor: Actor) => list.find(item => item.studentId === actor.studentId)!.membership;
    expect(row(owner).shared.given).toMatchObject([{ studentName: 'Maria S.', credits: 2, left: 1 }]); expect(row(relative)).toMatchObject({ status: 'active', credits: 1 });
    // A class booked by the relative blocks it, as if it were the owner's.
    await expect(manual('admin.payments.void', payment.id as string, { reason: 'devolvido' }, payment.version as number)).rejects.toMatchObject({ code: 'PT409', message: 'PAYMENT_IN_USE' });
    await cancel(relative, booked);
    expect(await manual('admin.payments.void', payment.id as string, { reason: 'devolvido' }, payment.version as number)).toMatchObject({ status: 'voided', membership: { credits: 0 } });
    expect(await member(relative)).toMatchObject({ credits: 0, shared: { received: [] } }); expect(await book(relative)).toMatchObject(refused);
  });

  test('undoing the pack while the relative books: never a class without a credit', async () => {
    for (let round = 0; round < 15; round++) {
      const buyer = await db.actor(); const guest = await db.actor(); const payment = await pack(buyer); await share(buyer, payment, guest, 1); const session = await lesson();
      const [booking, undo] = await Promise.allSettled([book(guest, session), manual('admin.payments.void', payment.id as string, { reason: 'devolvido' }, payment.version as number)]);
      const booked = booking.status === 'fulfilled' && booking.value.outcome === 'applied';
      expect(undo.status, `round ${round}`).toBe(booked ? 'rejected' : 'fulfilled');
      if (undo.status === 'rejected') expect(undo.reason).toMatchObject({ message: 'PAYMENT_IN_USE' });
    }
  });

  test('booking for the relative uses the received class, and the revenue does not change', async () => {
    const month = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7);
    const report = () => db.as(admin, async c => (await c.query('select public.studio_reports($1,$2::jsonb) r', ['month', JSON.stringify({ month })])).rows[0].r as Json);
    const payment = await pack(owner); const before = await report(); await share(owner, payment, relative, 1);
    expect(await report()).toMatchObject({ revenueCents: before.revenueCents, paymentsCount: before.paymentsCount });
    await db.command(admin, 'admin.reserve', { sessionId: await lesson(), studentId: relative.studentId }, null, key());
    expect((await member(relative)).credits).toBe(0); expect((await member(owner)).credits).toBe(19);
  });

  test('erasing a person hides the name and the classes can be taken back', async () => {
    const payment = await pack(owner); await share(owner, payment, relative, 2); await book(relative);
    const file = await db.read(admin, 'admin.students', relative.studentId);
    await db.as(admin, c => c.query('select public.studio_privacy(p_action => $1, p_id => $2, p_body => $3::jsonb, p_version => $4, p_expected_actor => $5)', ['admin.students.anonymize', relative.studentId, JSON.stringify({ confirm: 'ANONIMIZAR' }), file.version, admin.userId]));
    const gift = (await member(owner)).shared.given[0]; expect(gift).toMatchObject({ studentName: 'Aluno removido', credits: 2, left: 2 });
    expect(await takeBack(owner, gift.id)).toMatchObject({ credits: 2 }); expect((await member(owner)).credits).toBe(20);
  });
});

describe('the migration', () => {
  test('packs of 20 bought before can be shared; running it again changes nothing', async () => {
    const old = await pack(owner); await share(owner, old, relative, 2);
    const plans = await billing(admin, 'admin.read'); expect((plans.plans as Json[]).find(plan => plan.name === 'Pacote de 20 aulas')!.description).toBe('20 aulas para usar em até 90 dias. Dá para dividir com a família.');
    const before = [plans, await member(owner), await member(relative)]; await db.rows(await readFile(MIGRATION, 'utf8'));
    // docs/SETUP.md: after running this one again, the one that came later and redefines the same functions.
    await db.rows(await readFile('supabase/migrations/202701010001_monthly_absences.sql', 'utf8'));
    expect([await billing(admin, 'admin.read'), await member(owner), await member(relative)]).toEqual(before);
    // As it was before the migration: no columns, one pack already paid.
    await db.rows('begin; drop trigger studio_mark_shareable on app_private.plan_payments; alter table app_private.plans drop column shareable; alter table app_private.plan_payments drop column shareable; commit;');
    await db.rows(await readFile(MIGRATION, 'utf8')); expect(((await billing(owner, 'me.read')).payments as Json[])[0]).toMatchObject({ shareable: true, creditsLeft: 18 });
    expect((await pack(await db.actor(), 'Pacote de 10 aulas')).shareable).toBe(false);
  });
});
