// ISOLATED TEST HARNESS ONLY. Controlled Auth HTTP provider, NOT GoTrue/SMTP.
// The BFF, SSR guards, cookies, and ORIGINAL SQL migrations run unchanged.
// Never import this module from src or run it against a remote DB.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { TestPostgres, type Actor } from '../helpers/postgres';
import { startProviders } from './harness-providers.mjs';

const require = createRequire(import.meta.url); const db = new TestPostgres(); await db.start();
async function command(actor: Actor, action: string, body: unknown = {}, id: string | null = null, key: string | null = null, version: number | null = null, expectedActor: string | null = actor.userId) {
  return db.as(actor, async client => (await client.query('select public.studio_command(p_action => $1, p_id => $2, p_body => $3::jsonb, p_key => $4, p_version => $5, p_expected_actor => $6::uuid) result', [action, id, JSON.stringify(body), key, version, expectedActor])).rows[0].result);
}
// HARNESS_PROVIDERS=on: complete sign-up/invite/recovery/refresh, and local Asaas, Brevo and push.
// HARNESS_PROVIDERS=mercadopago: the same, with boleto and card on a local Mercado Pago.
const providers = process.env.HARNESS_PROVIDERS === 'on' ? await startProviders('asaas') : process.env.HARNESS_PROVIDERS === 'mercadopago' ? await startProviders('mercadopago') : null;
const ORIGIN = 'http://127.0.0.1:3210'; const SERVICE_KEY = 'test-service-placeholder';
const accounts = new Map<string, { actor: Actor; password: string | null; name: string; unconfirmed?: boolean; banned?: boolean; invited?: boolean; createdAt?: string }>();
for (const [email, role, name] of [['student-ui@example.invalid', 'student', 'TEST · Aluno UI'], ['admin-ui@example.invalid', 'admin', 'TEST · Admin UI']] as const) {
  const actor = await db.actor(role, { full_name: name });
  await db.rows('update auth.users set email=$1 where id=$2', [email, actor.userId]);
  accounts.set(email, { actor, password: 'test-browser-password-123', name });
}
const admin = accounts.get('admin-ui@example.invalid')!.actor;
// Whoever signs up with this e-mail is a teacher: administrator without payments (full-teacher.spec.ts).
await db.rows('insert into app_private.staff_admins(email_hash) values($1)', [createHash('sha256').update('professor-teste@example.invalid').digest('hex')]);
const settings = await db.read(admin, 'admin.settings');
const testPolicies = { bookingWindow: { mode: 'unrestricted' }, cancellation: { mode: 'unrestricted' }, eligibility: { mode: 'unrestricted' }, adminOnBehalf: { mode: 'unrestricted' } };
await command(admin, 'admin.settings.update', { policies: testPolicies }, null, null, settings.version as number);
const instructor = await command(admin, 'admin.instructors.create', { name: 'TEST · Instrutor de contrato' });
const bikes = await Promise.all(['TEST-B01', 'TEST-B02', 'TEST-B03'].map(label => command(admin, 'admin.bikes.create', { label })));
const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setUTCHours(18, 0, 0, 0);
const session = await command(admin, 'admin.sessions.create', { title: 'TEST · Aula de integração UI', instructorId: instructor.id, startsAt: tomorrow.toISOString(), endsAt: new Date(tomorrow.getTime() + 2700000).toISOString(), timezone: 'America/Sao_Paulo', capacity: 3, bikeMode: 'required', bikeIds: bikes.map(bike => bike.id), status: 'published' });
const sessionsByToken = new Map<string, { actor: Actor; email: string; exp: number }>();
const emailTokens = new Map<string, { email: string; type: string }>();
// Like GoTrue: refresh tokens rotate, and the previous one is tolerated for 10 seconds.
const refreshTokens = new Map<string, { email: string; actor: Actor; replacedAt?: number; replacedBy?: string }>();
let tokenTtl = 3600; let refreshes = 0;
function user(email: string, actor: Actor) { return { id: actor.userId, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: accounts.get(email)?.unconfirmed ? null : new Date().toISOString(), app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: { full_name: accounts.get(email)?.name }, created_at: accounts.get(email)?.createdAt ?? new Date().toISOString(), ...(accounts.get(email)?.invited ? { invited_at: new Date().toISOString() } : {}), identities: [] }; }
async function grant(email: string, current?: Actor) {
  const account = accounts.get(email)!; const actor = current ?? { ...account.actor, sessionId: randomUUID() };
  if (!current) await db.rows('insert into auth.sessions(id,user_id) values($1,$2)', [actor.sessionId, actor.userId]);
  const exp = Math.floor(Date.now() / 1000) + tokenTtl; const refresh_token = `test-refresh-${randomUUID()}`; refreshTokens.set(refresh_token, { email, actor });
  const access_token = `${Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: actor.userId, session_id: actor.sessionId, exp, jti: randomUUID(), iat: Math.floor(Date.now() / 1000), aud: 'authenticated', role: 'authenticated' })).toString('base64url')}.test-signature-not-gotrue`;
  sessionsByToken.set(access_token, { actor, email, exp });
  return { access_token, refresh_token, token_type: 'bearer', expires_in: tokenTtl, expires_at: exp, user: user(email, actor) };
}
async function closeSessions(userId: string, sessionId?: string) {
  for (const [token, value] of sessionsByToken) if (value.actor.userId === userId && (!sessionId || value.actor.sessionId === sessionId)) sessionsByToken.delete(token);
  for (const [token, value] of refreshTokens) if (value.actor.userId === userId && (!sessionId || value.actor.sessionId === sessionId)) refreshTokens.delete(token);
  await db.rows('delete from auth.sessions where user_id=$1 and ($2::uuid is null or id=$2)', [userId, sessionId ?? null]);
}
async function createAccount(email: string, password: string | null, metadata: Record<string, unknown>) {
  const actor: Actor = { userId: randomUUID(), sessionId: '', studentId: '' };
  await db.rows('insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)', [actor.userId, email, JSON.stringify(metadata)]);
  accounts.set(email, { actor, password, name: String(metadata.full_name ?? ''), unconfirmed: true, createdAt: new Date().toISOString() }); return actor;
}
async function sendAuthMail(email: string, type: 'signup' | 'invite' | 'recovery') {
  const token = randomUUID().replaceAll('-', ''); emailTokens.set(token, { email, type }); await providers!.authMail(email, type, token, ORIGIN);
}
type Reply = { status: number; body?: unknown };
/** The parts of GoTrue that depend on e-mail, passwords and time. null = not handled here. */
async function fullAuth(path: string, method: string, search: URLSearchParams, body: Record<string, unknown>, auth: { actor: Actor; email: string } | undefined, service: boolean): Promise<Reply | null> {
  const fail = (status: number, code: string): Reply => ({ status, body: { code, error_code: code, msg: code } });
  const email = String(body.email ?? '').toLowerCase();
  if (path === '/auth/v1/signup') {
    const known = accounts.get(email);
    if (known && !known.unconfirmed) return { status: 200, body: { id: randomUUID(), email, identities: [] } };
    const actor = known?.actor ?? await createAccount(email, String(body.password), body.data as Record<string, unknown> ?? {});
    await sendAuthMail(email, 'signup'); return { status: 200, body: user(email, actor) };
  }
  if (path === '/auth/v1/token') {
    if (search.get('grant_type') === 'refresh_token') {
      const given = refreshTokens.get(String(body.refresh_token)); if (!given) return fail(400, 'refresh_token_not_found');
      if (given.replacedAt && Date.now() - given.replacedAt > 10000) { await closeSessions(given.actor.userId, given.actor.sessionId); return fail(400, 'refresh_token_already_used'); }
      refreshes++; const session = await grant(given.email, given.actor);
      if (given.replacedBy) { refreshTokens.delete(session.refresh_token); session.refresh_token = given.replacedBy; } else { given.replacedAt = Date.now(); given.replacedBy = session.refresh_token; }
      return { status: 200, body: session };
    }
    const account = accounts.get(email);
    if (!account || account.password === null || account.password !== body.password) return fail(400, 'invalid_credentials');
    if (account.banned) return fail(400, 'user_banned');
    return account.unconfirmed ? fail(400, 'email_not_confirmed') : { status: 200, body: await grant(email) };
  }
  if (path === '/auth/v1/verify') {
    const token = emailTokens.get(String(body.token_hash)); if (!token || token.type !== body.type) return fail(403, 'otp_expired');
    emailTokens.delete(String(body.token_hash)); const account = accounts.get(token.email)!; account.unconfirmed = false;
    await db.rows('update auth.users set email_confirmed_at=coalesce(email_confirmed_at,now()) where id=$1', [account.actor.userId]);
    return { status: 200, body: await grant(token.email) };
  }
  if (path === '/auth/v1/resend') { if (body.type === 'signup' && accounts.get(email)?.unconfirmed) await sendAuthMail(email, 'signup'); return { status: 200, body: {} }; }
  if (path === '/auth/v1/recover') { if (accounts.has(email)) await sendAuthMail(email, 'recovery'); return { status: 200, body: {} }; }
  if (path === '/auth/v1/user' && method === 'PUT') { if (!auth) return fail(401, 'bad_jwt'); accounts.get(auth.email)!.password = String(body.password); return { status: 200, body: user(auth.email, auth.actor) }; }
  if (path === '/auth/v1/logout') { if (auth) await closeSessions(auth.actor.userId, search.get('scope') === 'global' ? undefined : auth.actor.sessionId); return { status: 204 }; }
  if (path === '/auth/v1/invite') {
    if (!service) return fail(401, 'not_admin'); if (accounts.has(email)) return fail(422, 'email_exists');
    const actor = await createAccount(email, null, body.data as Record<string, unknown> ?? {}); accounts.get(email)!.invited = true; await sendAuthMail(email, 'invite'); return { status: 200, body: user(email, actor) };
  }
  if (path === '/auth/v1/admin/users' && method === 'GET') {
    if (!service) return fail(401, 'not_admin'); const page = Number(search.get('page') || 1), size = Number(search.get('per_page') || 50);
    return { status: 200, body: { aud: 'authenticated', users: [...accounts].slice((page - 1) * size, page * size).map(([address, account]) => user(address, account.actor)) } };
  }
  if (path.startsWith('/auth/v1/admin/users/') && method === 'GET') {
    if (!service) return fail(401, 'not_admin'); const found = [...accounts].find(([, account]) => account.actor.userId === path.split('/').at(-1)); return found ? { status: 200, body: user(found[0], found[1].actor) } : fail(404, 'user_not_found');
  }
  if (path.startsWith('/auth/v1/admin/users/') && method === 'PUT') {
    if (!service) return fail(401, 'not_admin'); const id = path.split('/').at(-1)!; const found = [...accounts].find(([, account]) => account.actor.userId === id); if (!found) return fail(404, 'user_not_found');
    // Only the confirmation by hand: the address and the password stay.
    if (body.email === undefined) { if (body.email_confirm) { found[1].unconfirmed = false; await db.rows('update auth.users set email_confirmed_at=coalesce(email_confirmed_at,now()) where id=$1', [id]); } return { status: 200, body: user(found[0], found[1].actor) }; }
    accounts.delete(found[0]); accounts.set(email, { ...found[1], password: String(body.password), name: '', banned: !!body.ban_duration }); await db.rows('update auth.users set email=$1 where id=$2', [email, id]); await closeSessions(id);
    return { status: 200, body: { id, email } };
  }
  return null;
}
/** What a spec cannot wait for (hours, days) or see from outside. */
async function control(body: { action: string; id?: string; value?: number; payment?: Record<string, unknown> }) {
  if (body.action === 'token-ttl') tokenTtl = body.value!;
  else if (body.action === 'asaas-down') providers!.asaas.down = !!body.value;
  // The payment as Mercado Pago has it now (a new one, or a new situation of the same id).
  else if (body.action === 'mercadopago-payment') { const { payments } = providers!.mercadoPago; const at = payments.findIndex(item => item.id === body.payment!.id); if (at < 0) payments.push(body.payment!); else payments[at] = body.payment!; }
  else if (body.action === 'reserved-hours-ago') await db.rows("update app_private.reservations set created_at=created_at-make_interval(hours=>$2) where session_id=$1", [body.id, body.value]);
  else if (body.action === 'plan-expires-in-hours') await db.rows("update app_private.plan_payments set expires_at=now()+make_interval(hours=>$2) where id=$1", [body.id, body.value]);
  else if (body.action === 'absence-rule-days-ago') await db.rows('update app_private.billing_settings set absence_rule_since=now()-make_interval(days=>$1)', [body.value]);
  else if (body.action === 'plans-started-days-ago') await db.rows("update app_private.plan_payments set starts_at=now()-make_interval(days=>$1) where status='paid'", [body.value]);
  // The class is over: it started this many minutes ago and lasted 45.
  else if (body.action === 'class-started-minutes-ago') await db.rows('update app_private.class_sessions set starts_at=now()-make_interval(mins=>$2), ends_at=now()-make_interval(mins=>$2-45) where id=$1', [body.id, body.value]);
  else if (body.action === 'notices-waited-minutes') await db.rows('update app_private.notification_outbox set created_at=created_at-make_interval(mins=>$1) where done_at is null', [body.value]);
  else throw new Error('unknown control action');
}
const provider = createServer(async (request, response) => {
  response.setHeader('content-type', 'application/json'); response.setHeader('cache-control', 'no-store');
  const send = (status: number, body: unknown) => { response.statusCode = status; response.end(JSON.stringify(body)); };
  try {
    const url = new URL(request.url!, 'http://127.0.0.1:3211');
    let raw = ''; for await (const chunk of request) raw += chunk.toString(); const body = raw ? JSON.parse(raw) : {};
    const auth = sessionsByToken.get((request.headers.authorization ?? '').replace(/^Bearer /i, ''));
    if (providers && url.pathname === '/__test/providers') return send(200, { mail: providers.mail, push: providers.push.length, asaas: providers.asaas, mercadoPago: providers.mercadoPago, refreshes });
    if (providers && url.pathname === '/__test/control') { await control(body); return send(200, {}); }
    const service = request.headers.authorization === `Bearer ${SERVICE_KEY}`;
    if (auth && auth.exp <= Date.now() / 1000) return send(401, { code: 'bad_jwt', msg: 'token is expired' });
    if (providers && url.pathname.startsWith('/auth/v1/')) { const reply = await fullAuth(url.pathname, request.method!, url.searchParams, body, auth, service); if (reply) return send(reply.status, reply.body); }
    if (url.pathname === '/__test/state') return send(200, { providers: providers?.secrets ?? null, sessionId: session.id, bikeIds: bikes.map(bike => bike.id), startsAt: session.startsAt, instructorId: instructor.id, studentId: accounts.get('student-ui@example.invalid')!.actor.studentId });
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') { const account = accounts.get(body.email); return account && body.password === account.password ? send(200, await grant(body.email)) : send(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' }); }
    if (url.pathname === '/auth/v1/user') return auth ? send(200, user(auth.email, auth.actor)) : send(401, { code: 'bad_jwt', msg: 'Invalid test session' });
    if (url.pathname === '/auth/v1/logout') return send(204, undefined);
    // Auth admin update (LGPD anonymization swaps e-mail/bans): accept and echo.
    if (url.pathname.startsWith('/auth/v1/admin/users/') && request.method === 'PUT') return send(200, { id: url.pathname.split('/').at(-1), ...body });
    if (url.pathname === '/auth/v1/admin/users' && request.method === 'GET') return send(200, { aud: 'authenticated', users: [] });
    if (url.pathname === '/auth/v1/recover') return send(200, {});
    if (url.pathname === '/auth/v1/signup') return send(200, { user: { id: randomUUID(), email: body.email, identities: [] }, session: null });
    if (url.pathname.startsWith('/rest/v1/rpc/')) {
      const functionName = url.pathname.split('/').at(-1);
      let result;
      if (functionName === 'studio_auth_bridge') result = await db.bridge(body.p_action, body.p_body);
      else if (functionName === 'studio_health') result = await db.as(null, async c => (await c.query('select public.studio_health() result')).rows[0].result, 'anon');
      else if (providers && functionName === 'studio_notifications_dispatch') { if (!service) return send(401, { code: 'PT401', message: 'UNAUTHENTICATED' }); result = await db.as(null, async c => (await c.query('select public.studio_notifications_dispatch($1,$2::jsonb) result', [body.p_action, JSON.stringify(body.p_body ?? {})])).rows[0].result, 'service_role'); }
      else if (functionName === 'studio_public_info') result = (await db.rows<{ result: unknown }>('select public.studio_public_info() result'))[0].result;
      // Server-only (service_role) RPC of the Asaas integration, as PostgREST would run it.
      else if (functionName === 'studio_asaas') result = await db.as(null, async c => (await c.query('select public.studio_asaas($1,$2::jsonb) result', [body.p_action, JSON.stringify(body.p_body ?? {})])).rows[0].result, 'service_role');
      else if (auth && ['studio_waitlist', 'studio_class_message', 'studio_payments_admin', 'studio_payment_reviews', 'studio_privacy', 'studio_reports', 'studio_bike_availability', 'studio_asaas_settings', 'studio_credits'].includes(functionName ?? '')) {
        // v2 RPCs: forward with named arguments exactly as PostgREST would.
        const keys = Object.keys(body ?? {}).filter(key => /^p_[a-z_]+$/.test(key));
        const values = keys.map(key => body[key] !== null && typeof body[key] === 'object' ? JSON.stringify(body[key]) : body[key] ?? null);
        result = await db.as(auth.actor, async c => (await c.query(`select public.${functionName}(${keys.map((key, index) => `${key} => $${index + 1}`).join(', ')}) result`, values)).rows[0].result);
      }
      else {
        if (!auth) return send(401, { code: 'PT401', message: 'UNAUTHENTICATED' });
        if (functionName === 'studio_session') result = await db.session(auth.actor, body.p_action);
        else if (functionName === 'studio_read') result = await db.read(auth.actor, body.p_resource, body.p_id, body.p_query);
        else if (functionName === 'studio_catalog_search') result = await db.as(auth.actor, async c => (await c.query('select public.studio_catalog_search($1,$2,$3,$4) result', [body.p_resource, body.p_term, body.p_limit, body.p_offset])).rows[0].result);
        else if (functionName === 'studio_cancelled_history') result = await db.as(auth.actor, async c => (await c.query('select public.studio_cancelled_history($1,$2,$3) result', [body.p_limit, body.p_offset, body.p_session_id])).rows[0].result);
        else if (functionName === 'studio_create_session_series') result = await db.as(auth.actor, async c => (await c.query('select public.studio_create_session_series($1::jsonb,$2,$3::uuid) result', [JSON.stringify(body.p_body), body.p_key, body.p_expected_actor])).rows[0].result);
        else if (functionName === 'studio_billing') result = await db.as(auth.actor, async c => (await c.query('select public.studio_billing($1,$2,$3::jsonb,$4,$5::uuid) result', [body.p_action, body.p_id ?? null, JSON.stringify(body.p_body ?? {}), body.p_version ?? null, body.p_expected_actor ?? null])).rows[0].result);
        else if (functionName === 'studio_notifications_me') result = await db.as(auth.actor, async c => (await c.query('select public.studio_notifications_me($1,$2::jsonb,$3::uuid) result', [body.p_action, JSON.stringify(body.p_body ?? {}), body.p_expected_actor ?? null])).rows[0].result);
        else if (functionName === 'studio_command') result = await command(auth.actor, body.p_action, body.p_body, body.p_id, body.p_key, body.p_version, body.p_expected_actor ?? null);
        else return send(404, { code: 'not_found' });
      }
      return send(200, result);
    }
    return send(404, { code: 'test_route_not_found' });
  } catch (error) { const detail = error as { code?: string; message?: string }; return send(/^PT\d{3}$/.test(detail.code ?? '') ? Number(detail.code!.slice(2)) : 500, { code: detail.code ?? 'TEST_ERROR', message: detail.message ?? 'Test provider failed' }); }
});
await new Promise<void>(resolve => provider.listen(3211, '127.0.0.1', resolve));
// Throwaway VAPID pair per harness run so the push UI can be exercised; never a
// real key. HARNESS_PUSH=off runs the app as if push were not configured.
const vapid = process.env.HARNESS_PUSH === 'off' ? null : (require('web-push') as { generateVAPIDKeys: () => { publicKey: string; privateKey: string } }).generateVAPIDKeys();
const pushEnv = vapid ? { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: 'mailto:harness@example.invalid' } : { VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' };
const child = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', '3210'], { cwd: process.cwd(), env: { ...process.env, ...pushEnv, ...providers?.env, APP_ENV: 'test', APP_ORIGIN: ORIGIN, SUPABASE_URL: 'http://127.0.0.1:3211', SUPABASE_PUBLISHABLE_KEY: 'test-publishable-placeholder', SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, RATE_LIMIT_SECRET: 'test-browser-only-rate-secret-1234567890' }, stdio: 'inherit', windowsHide: true });
let stopped = false;
async function shutdown() { if (stopped) return; stopped = true; child.kill(); provider.close(); providers?.close(); await db.stop(); process.exit(0); }
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown); child.on('exit', shutdown);
console.log('ISOLATED browser harness: controlled Auth HTTP + native PostgreSQL; NOT real GoTrue/SMTP.');
