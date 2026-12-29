import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres, type Actor, type Json } from '../helpers/postgres';

// Many people doing everything at the same time, in random order: students reserve, cancel, buy,
// pay (with repeated Asaas notices) and enter waiting lists while the teacher confirms, undoes,
// moves and cancels. Afterwards the books must balance. CHAOS_SEED repeats a run; CHAOS_STEPS
// makes it longer.
const db = new TestPostgres(); let admin: Actor; let teacher: string;
const seed = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 1e9)); const STEPS = Number(process.env.CHAOS_STEPS ?? 600); const WORKERS = 24;
let state = seed; const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
const key = () => randomUUID(); const hour = 3600000;
const billing = (actor: Actor, action: string, id: string | null = null, body: unknown = {}, version: number | null = null) =>
  db.as(actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5) r', [action, id, JSON.stringify(body), version, actor.userId])).rows[0].r as Json);
const asaas = (action: string, body: unknown) => db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) r', [action, JSON.stringify(body)])).rows[0].r as Json, 'service_role');
const paymentsAdmin = (action: string, id: string | null, body: unknown, paymentKey: string | null, version: number | null) =>
  db.as(admin, async c => (await c.query('select public.studio_payments_admin($1,$2,$3::jsonb,$4,$5,$6) r', [action, id, JSON.stringify(body), paymentKey, version, admin.userId])).rows[0].r as Json);
const waitlist = (actor: Actor, action: string, id: string) => db.as(actor, async c => (await c.query('select public.studio_waitlist($1,$2,$3) r', [action, id, actor.userId])).rows[0].r as Json);

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin'); teacher = (await db.command(admin, 'admin.instructors.create', { name: 'TEST chaos' })).id as string;
  const settings = await db.read(admin, 'admin.settings');
  await db.command(admin, 'admin.settings.update', { policies: { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'restricted', maxActiveReservations: 4 }, adminOnBehalf: { mode: 'unrestricted' } } }, null, null, settings.version as number);
  const current = (await billing(admin, 'admin.read')).billing as Json;
  await billing(admin, 'admin.billing.update', null, { pixKey: 'chaos@example.invalid', pixName: 'Chaos', pixCity: 'Holambra', requirePlan: true }, current.version as number);
});
afterAll(async () => { await db.stop(); });

test(`${STEPS} random operations by ${WORKERS} people at once keep every rule (seed ${seed})`, async () => {
  const students = await Promise.all(Array.from({ length: 16 }, () => db.actor()));
  const bikeIds = (await Promise.all(Array.from({ length: 5 }, () => db.command(admin, 'admin.bikes.create', { label: `C-${key()}`.slice(0, 40) })))).map(bike => bike.id as string);
  const sessions: string[] = [];
  for (let i = 0; i < 8; i++) { const startsAt = new Date(Date.now() + (24 + i * 3) * hour).toISOString(); sessions.push((await db.command(admin, 'admin.sessions.create', { title: `TEST chaos ${i}`, instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString(), timezone: 'America/Sao_Paulo', capacity: 3 + i % 3, bikeMode: 'required', bikeIds, status: 'published' })).id as string); }
  const plan = await billing(admin, 'admin.plans.create', null, { name: 'Chaos 3', kind: 'credits', classCredits: 3, priceCents: 3000, durationDays: 30, active: true });
  const all = (await billing(admin, 'admin.read')).plans as Json[]; const monthly = all.find(item => item.name === 'Mensal ilimitado')!; const single = all.find(item => item.name === 'Aula avulsa')!;

  const refused = new Map<string, number>(); const broken: string[] = []; const done = new Map<string, number>(); const events: Json[] = [];
  const confirmed = (who?: Actor) => db.rows<{ id: string; user_id: string; session_id: string }>("select r.id,s.user_id,r.session_id from app_private.reservations r join app_private.students s on s.id=r.student_id where r.status='confirmed' and ($1::uuid is null or s.user_id=$1) order by random() limit 1", [who?.userId ?? null]);
  const operations: Record<string, (who: Actor) => Promise<unknown>> = {
    reserve: who => db.command(who, 'reserve', { sessionId: pick(sessions), bikeId: pick(bikeIds) }, null, key()),
    // The same tap sent several times (bad network): one reservation at most.
    reserveRepeated: who => { const body = { sessionId: pick(sessions), bikeId: pick(bikeIds) }; const once = key(); return Promise.all([1, 2, 3].map(() => db.command(who, 'reserve', body, null, once))).then(answers => { if (new Set(answers.map(answer => JSON.stringify([answer.outcome, answer.reference]))).size !== 1) broken.push('same key, different answers'); return answers[0]; }); },
    cancel: async who => { const [mine] = await confirmed(who); return mine && db.command(who, 'cancel', {}, mine.id, key()); },
    adminCancel: async () => { const [any] = await confirmed(); return any && db.command(admin, 'admin.cancel', {}, any.id, key()); },
    buyAndPay: async who => {
      const order = await billing(who, 'me.checkout', null, { planId: pick([plan, plan, monthly, single]).id }); const linkId = `pix_${key().slice(0, 16)}`;
      await asaas('checkout.attach', { paymentId: order.id, linkId, payload: `000201${linkId}`, method: 'pix' });
      const event = { id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 12)}`, pixQrCodeId: linkId, billingType: 'PIX', value: Number(order.amountCents) / 100 } };
      const confirmation = { ...event, id: `evt_${key()}`, event: 'PAYMENT_CONFIRMED' }; events.push(event);
      // Asaas repeats notices, sometimes together.
      const answers = await Promise.all([event, event, confirmation, event].map(item => asaas('event', item)));
      if (answers.filter(answer => answer.outcome === 'paid').length > 1) broken.push('one payment freed two plans');
    },
    // Several half-price codes saved, then paid together: one class only.
    halfPriceTwice: async who => {
      const codes: { linkId: string; value: number }[] = [];
      for (let i = 0; i < 3; i++) { const order = await billing(who, 'me.checkout', null, { planId: single.id }); const linkId = `pix_${key().slice(0, 16)}`; await asaas('checkout.attach', { paymentId: order.id, linkId, payload: `000201${linkId}`, method: 'pix' }); codes.push({ linkId, value: Number(order.amountCents) / 100 }); if (i < 2) await billing(who, 'me.payment.cancel', order.id as string); }
      const answers = await Promise.all(codes.map(({ linkId, value }) => asaas('event', { id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 12)}`, pixQrCodeId: linkId, billingType: 'PIX', value } }).then(answer => ({ value, outcome: answer.outcome }))));
      if (answers.filter(answer => answer.value === 32.5 && answer.outcome === 'paid').length > 1) broken.push('two classes at half price');
    },
    smallerValue: async who => {
      const order = await billing(who, 'me.checkout', null, { planId: plan.id }); const linkId = `pix_${key().slice(0, 16)}`; await asaas('checkout.attach', { paymentId: order.id, linkId, payload: `000201${linkId}`, method: 'pix' });
      const answer = await asaas('event', { id: `evt_${key()}`, event: 'PAYMENT_RECEIVED', payment: { id: `pay_${key().slice(0, 12)}`, pixQrCodeId: linkId, billingType: 'PIX', value: .01 } }); if (answer.outcome === 'paid') broken.push('one cent freed a plan');
    },
    oldNotice: async () => { const event = pick(events); return event && asaas('event', event); },
    cancelOrder: async who => { const pending = ((await billing(who, 'me.read')).membership as Json).pending as Json | null; return pending && billing(who, 'me.payment.cancel', pending.id as string); },
    confirmByHand: async () => { const [order] = await db.rows<{ id: string; version: string }>("select id,version from app_private.plan_payments where status='pending' order by random() limit 1"); return order && billing(admin, 'admin.payments.confirm', order.id, {}, Number(order.version)); },
    undoPayment: async () => { const [paid] = await db.rows<{ id: string; version: string }>("select id,version from app_private.plan_payments where status='paid' order by random() limit 1"); return paid && paymentsAdmin('admin.payments.void', paid.id, { reason: 'chaos' }, null, Number(paid.version)); },
    joinList: who => waitlist(who, 'join', pick(sessions)), leaveList: who => waitlist(who, 'leave', pick(sessions)),
    capacity: async () => { const id = pick(sessions); const [row] = await db.rows<{ version: string }>('select version from app_private.class_sessions where id=$1', [id]); return db.command(admin, 'admin.sessions.update', { capacity: 2 + Math.floor(random() * 4) }, id, null, Number(row.version)); },
    look: who => Promise.all([db.read(who, 'sessions'), billing(who, 'me.read'), billing(admin, 'admin.memberships')]),
  };
  const names = [...Object.keys(operations), 'reserve', 'reserve', 'reserve', 'cancel', 'buyAndPay', 'buyAndPay']; let left = STEPS;
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (left-- > 0) {
      const name = pick(names);
      try { const answer = await operations[name](pick(students)) as Json | undefined; const outcome = answer?.outcome === 'rejected' ? `${name}:${String((answer.reference as Json | undefined)?.code ?? answer.code ?? 'rejected')}` : name; done.set(outcome, (done.get(outcome) ?? 0) + 1); }
      catch (caught) {
        const { code = '', message = '' } = caught as { code?: string; message?: string };
        // PTxxx = a refusal the app explains to the person. Anything else is a failure of ours.
        if (/^PT4\d\d$/.test(code)) refused.set(`${name}:${message}`, (refused.get(`${name}:${message}`) ?? 0) + 1); else broken.push(`${name}: ${code} ${message}`);
      }
    }
  }));
  console.log(JSON.stringify({ seed, done: Object.fromEntries(done), refused: Object.fromEntries(refused) }));
  expect(broken, `seed ${seed}`).toEqual([]);
  expect(done.get('reserve') ?? 0).toBeGreaterThan(5); expect(done.get('buyAndPay') ?? 0).toBeGreaterThan(5);

  const none = async (rule: string, sql: string) => expect(await db.rows(sql), `${rule} (seed ${seed})`).toEqual([]);
  await none('a class never has more people than places', "select c.id from app_private.class_sessions c join app_private.reservations r on r.session_id=c.id and r.status='confirmed' group by c.id having count(*)>c.capacity");
  await none('a bike has one person per class', "select session_id,bike_id from app_private.reservations where status='confirmed' and bike_id is not null group by 1,2 having count(*)>1");
  await none('a person is once in a class', "select session_id,student_id from app_private.reservations where status='confirmed' group by 1,2 having count(*)>1");
  await none('nobody passes the limit of 4', "select student_id from app_private.reservations r join app_private.class_sessions c on c.id=r.session_id where r.status='confirmed' and c.status='published' and c.ends_at>now() group by 1 having count(*)>4");
  await none('a pack never spends more classes than it has', "select p.id from app_private.plan_payments p where p.kind='credits' and p.status='paid' and app_private.credits_left(p.id)<0");
  await none('one class spends one credit', 'select reservation_id from app_private.credit_uses group by 1 having count(*)>1');
  await none('one open order per person', "select student_id from app_private.plan_payments where status='pending' group by 1 having count(*)>1");
  await none('one Asaas payment frees one plan', "select provider_payment_id from app_private.plan_payments where provider_payment_id is not null group by 1 having count(*)>1");
  await none('one class at half price per person', "select student_id from app_private.plan_payments where status='paid' and first_purchase group by 1 having count(*)>1");
  await none('every paid order has its dates', "select id from app_private.plan_payments where status='paid' and (starts_at is null or expires_at is null or expires_at<=starts_at)");
  await none('every real payment was handled', "select id from app_private.asaas_events where outcome is null");
}, 300000);

test('somebody cancels while a person of the waiting list books the same class: both work', async () => {
  const bike = (await db.command(admin, 'admin.bikes.create', { label: `W-${key()}`.slice(0, 40) })).id; const startsAt = new Date(Date.now() + 48 * hour).toISOString();
  const session = await db.command(admin, 'admin.sessions.create', { title: 'TEST chaos list', instructorId: teacher, startsAt, endsAt: new Date(Date.parse(startsAt) + hour).toISOString(), timezone: 'America/Sao_Paulo', capacity: 1, bikeMode: 'none', bikeIds: [bike], status: 'published' });
  const [first, next] = await Promise.all([db.actor(), db.actor()]); const single = ((await billing(admin, 'admin.read')).plans as Json[]).find(item => item.name === 'Aula avulsa')!;
  for (const person of [first, next]) { const order = await billing(person, 'me.checkout', null, { planId: single.id }); await billing(admin, 'admin.payments.confirm', order.id as string, {}, order.version as number); }
  const reservation = (await db.command(first, 'reserve', { sessionId: session.id }, null, key())).reference as Json; await waitlist(next, 'join', session.id as string);
  // The cancellation holds the class and stops at its own reservation; meanwhile the other person books and waits for the class.
  const pause = () => new Promise(resolve => setTimeout(resolve, 400)); let both!: Promise<Json[]>;
  await db.dba(async c => { await c.query('begin'); await c.query('select 1 from app_private.reservations where id=$1 for update', [reservation.reservationId]);
    const cancelled = db.command(admin, 'admin.cancel', {}, reservation.reservationId as string, key()); await pause(); both = Promise.all([cancelled, db.command(next, 'reserve', { sessionId: session.id }, null, key())]); both.catch(() => {}); await pause(); await c.query('commit'); });
  expect((await both).map(answer => answer.outcome)).toEqual(['applied', 'applied']);
}, 60000);
