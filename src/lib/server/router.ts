import 'server-only';
import { z } from 'zod';
import * as C from '@/contracts';
import { ApiError } from './errors';
import { env } from './env';
import { body, endpoint, expectedActor, version } from './http';
import { rpc } from './rpc';
import { asaasConfig, asaasEnabled, boletoCardEnabled, createPaymentLink, createPixCode, deactivatePaymentLinks, pixAddressKey, serviceAsaas } from './asaas';
import { createPreference, isMercadoPagoUrl, mercadoPagoConfig, mercadoPagoEnabled, mercadoPagoStatus } from './mercadopago';
import { authAdminClient, clearAuthCookies, serverClient } from './supabase';
import { anonymizeAuthIdentity, authenticated, authRateLimit, confirmPendingAccount, establish, grantRecovery, logout, pendingAccounts, resetWithRecovery, verifiedSession } from '@/modules/identity/service';
import { bookingCommand } from '@/modules/bookings/service';
import { dispatchSoon } from './notifications';
import { pushConfig } from './notifications/channels';
import { afterReservationCancel, NOT_HANDLED as WAITLIST_NOT_HANDLED, waitlistRoutes } from './waitlist';
import { billingExtraRoute, NOT_HANDLED as BILLING_NOT_HANDLED, reportExportResponse } from './billing-extra';
import { meExportResponse, privacyRoute, termsOf } from './privacy';
import { sharedClassesRoute } from './shared-classes';

export function parseQuery(request: Request, allowed: string[]) {
  const search = new URL(request.url).searchParams;
  const values: Record<string, string> = {};
  for (const [key, value] of search) {
    if (!allowed.includes(key) || key in values) throw new ApiError(422, 'INVALID_QUERY');
    values[key] = value;
  }
  return C.listQuery.parse(values);
}
async function emptyBody(request: Request) { return request.body ? body(request, C.empty) : {}; }
function id(value: string) { return C.uuid.parse(value); }
function key(request: Request) { return C.operationKey.parse(request.headers.get('idempotency-key') ?? ''); }

// Money, the Studio rules, the month report and letting in who did not confirm the e-mail.
const OWNERS_ONLY = new Set(['billing', 'plans', 'memberships', 'payments', 'settings', 'reports', 'pending-accounts']);
// Creating classes (one or a weekly series). A teacher still changes and cancels the ones that exist.
const OWNERS_CREATE = new Set(['sessions', 'session-series']);
// The list of teachers: a teacher only reads it, to choose who gives a class.
const OWNERS_CHANGE = new Set(['instructors']);

/** On whose page this person pays by boleto or card: Mercado Pago when it is on for them, otherwise Asaas; null = only Pix. */
function cardProvider(owner: boolean) {
  const mercadoPago = mercadoPagoConfig(); if (mercadoPagoEnabled(mercadoPago, owner)) return { name: 'mercadopago' as const, config: mercadoPago };
  const asaas = asaasConfig(); return boletoCardEnabled(asaas) ? { name: 'asaas' as const, config: asaas } : null;
}

/** An e-mail the provider did not send (its hourly limit, its SMTP) is otherwise invisible: the person only reads a generic answer. Codes only. */
function emailRefused(action: string, error: { status?: number; code?: string }) { console.warn(JSON.stringify({ code: 'AUTH_EMAIL_REFUSED', action, status: error.status ?? null, reason: error.code ?? null })); }

async function authRoute(request: Request, action: string) {
  if (request.method !== 'POST') throw new ApiError(405, 'METHOD_NOT_ALLOWED');
  if (action === 'signup') {
    const input = await body(request, C.signupWithTerms); await authRateLimit(request, 'signup', input.email);
    await clearAuthCookies('recovery');
    const client = await serverClient();
    // terms_version is recorded with the server time by the studio_auth_user_terms trigger.
    const { data, error } = await client.auth.signUp({ email: input.email, password: input.password, options: { data: { full_name: input.fullName, terms_version: input.termsVersion }, emailRedirectTo: `${env().APP_ORIGIN}/auth/callback` } });
    const exists = ['user_already_exists', 'email_exists'].includes(error?.code ?? ''); if (error && !exists) emailRefused(action, error);
    // The provider has its own limits, and for it all the students are one server: never blame the data or the password.
    if (error?.status === 429) throw new ApiError(429, 'SIGNUP_BUSY');
    if (error && !exists) throw new ApiError(error.status && error.status < 500 ? 422 : 503, 'SIGNUP_FAILED');
    if (data.session) await establish(client);
    return { accepted: true, message: 'Se necessário, confira seu e-mail para confirmar o cadastro.' };
  }
  if (action === 'resend') {
    // The sign-up e-mail again. Same answer whether the account exists, is confirmed, or asked less than a minute ago.
    const input = await body(request, C.recovery); await authRateLimit(request, 'resend', input.email);
    const client = await serverClient();
    const { error } = await client.auth.resend({ type: 'signup', email: input.email, options: { emailRedirectTo: `${env().APP_ORIGIN}/auth/callback` } });
    if (error) emailRefused(action, error);
    if (error && (!error.status || error.status >= 500)) throw new ApiError(503, 'RESEND_UNAVAILABLE');
    if (error?.code === 'over_request_rate_limit') throw new ApiError(429, 'RATE_LIMITED');
    return { accepted: true };
  }
  if (action === 'login') {
    const input = await body(request, C.credentials); await authRateLimit(request, 'login', input.email);
    await clearAuthCookies('recovery');
    const client = await serverClient();
    const { error } = await client.auth.signInWithPassword(input);
    // The provider only says so after checking the password, so this reveals nothing to a stranger.
    if (error?.code === 'email_not_confirmed') throw new ApiError(401, 'EMAIL_NOT_CONFIRMED');
    if (error?.status === 429) throw new ApiError(429, 'RATE_LIMITED');
    if (error) throw new ApiError(error.status && error.status >= 500 ? 503 : 401, 'INVALID_CREDENTIALS');
    return establish(client);
  }
  if (action === 'recovery') {
    const input = await body(request, C.recovery); await authRateLimit(request, 'recovery', input.email);
    // A dedicated PKCE cookie namespace is used ONLY by this recovery initiation.
    await clearAuthCookies('recovery');
    const client = await serverClient('recovery');
    const { error } = await client.auth.resetPasswordForEmail(input.email, { redirectTo: `${env().APP_ORIGIN}/auth/callback?flow=recovery` });
    if (error) emailRefused(action, error);
    if (error && (!error.status || error.status >= 500)) throw new ApiError(503, 'RECOVERY_UNAVAILABLE');
    if (error?.code === 'over_request_rate_limit') throw new ApiError(429, 'RATE_LIMITED'); // Refused before looking at the address: it says nothing about the account.
    // Uniform response for nonexistent, disabled and valid addresses/provider anti-abuse errors.
    return { accepted: true, message: 'Se a conta puder receber recuperação, enviaremos as instruções.' };
  }
  if (action === 'reset-password') {
    const input = await body(request, C.resetPassword); await authRateLimit(request, 'reset-password');
    return resetWithRecovery(input.password);
  }
  if (action === 'confirm') {
    const input = await body(request, C.confirmation); await authRateLimit(request, 'confirm');
    // An invited student has no password yet: same one-use grant as a recovery, to create it.
    const scope = input.type === 'signup' ? 'normal' : 'recovery';
    const client = await serverClient(scope);
    const { error } = await client.auth.verifyOtp({ token_hash: input.tokenHash, type: input.type });
    if (error?.status === 429) throw new ApiError(429, 'RATE_LIMITED'); // The link was not used: it still works.
    if (error) { await clearAuthCookies(scope); throw new ApiError(401, 'CONFIRMATION_INVALID'); }
    if (scope === 'recovery') { await grantRecovery(client); return { recoveryVerified: true }; }
    return establish(client);
  }
  if (action === 'logout') { await emptyBody(request); return logout(); }
  throw new ApiError(404, 'NOT_FOUND');
}

export async function dispatch(request: Request, path: string[]): Promise<unknown> {
  const method = request.method;
  if (path[0] === 'auth' && path.length === 2) return authRoute(request, path[1]);
  // Public by design: the VAPID public key is what browsers need to subscribe.
  if (path.join('/') === 'notifications/vapid-public-key' && method === 'GET') {
    const config = pushConfig(); if (!config) throw new ApiError(503, 'PUSH_UNCONFIGURED');
    return { publicKey: config.publicKey } satisfies C.VapidPublicKeyDTO;
  }
  const admin = path[0] === 'admin';
  const { client, identity, user } = await authenticated(admin);
  // Only for the owners (who sees money); a teacher is an administrator of everything else.
  if (admin && !identity.finance && (OWNERS_ONLY.has(path[1]) || method === 'POST' && path.length === 2 && OWNERS_CREATE.has(path[1]) || method !== 'GET' && OWNERS_CHANGE.has(path[1]))) throw new ApiError(403, 'FORBIDDEN');
  const privateMutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) && ['me', 'reservations', 'admin'].includes(path[0]);
  // Check the form/intent owner before parsing its body, consuming a key, or external effects.
  const boundActor = privateMutation ? expectedActor(request, identity.userId) : null;
  const read = (resource: string, resourceId: string | null = null, query: unknown = {}) => rpc(client, 'studio_read', { p_resource: resource, p_id: resourceId, p_query: query });
  const command = (action: string, input: unknown, resourceId: string | null = null, v: number | null = null) => rpc(client, 'studio_command', { p_action: action, p_id: resourceId, p_body: input, p_version: v, p_expected_actor: boundActor }, true);
  for (const route of [billingExtraRoute, sharedClassesRoute, privacyRoute]) {
    const handled = await route({ request, path, method, client, boundActor, finance: identity.finance });
    if (handled !== BILLING_NOT_HANDLED) return handled;
  }
  if (path.length === 1 && path[0] === 'session' && method === 'GET') return identity;
  const extra = await waitlistRoutes(request, path, { client, userId: identity.userId });
  if (extra !== WAITLIST_NOT_HANDLED) return extra;
  if (path.length === 1 && path[0] === 'me') {
    if (method === 'GET') return { ...await read('me'), email: user.email ?? null, ...await termsOf(client) };
    if (method === 'PATCH') return { ...await command('me.update', await body(request, C.profileUpdate), null, version(request)), email: user.email ?? null, ...await termsOf(client) };
  }
  if (path[0] === 'me' && path[1] === 'operations' && path.length === 3 && method === 'GET') return read('operations', null, { key: C.operationKey.parse(path[2]) });
  if (path.join('/') === 'me/reservations' && method === 'GET') {
    const query = parseQuery(request, ['limit', 'offset', 'history', 'sessionId', 'cancelledOnly']);
    if (query.cancelledOnly) return rpc(client, 'studio_cancelled_history', { p_limit: query.limit ?? 30, p_offset: query.offset ?? 0, p_session_id: query.sessionId ?? null });
    return read('reservations', null, query);
  }
  if (path[0] === 'sessions' && method === 'GET') {
    if (path.length === 1) return read('sessions', null, parseQuery(request, ['limit', 'offset', 'from', 'to']));
    if (path.length === 2) return read('sessions', id(path[1]));
    if (path.length === 3 && path[2] === 'bikes') return read('session_bikes', id(path[1]));
  }
  if (path[0] === 'me' && path[1] === 'notifications') {
    const notifications = (action: string, input: unknown = {}) => rpc<C.NotificationPrefsDTO>(client, 'studio_notifications_me', { p_action: action, p_body: input, p_expected_actor: boundActor });
    if (path.length === 2 && method === 'GET') return notifications('read');
    if (path.length === 2 && method === 'PATCH') return notifications('update', await body(request, C.notificationPrefsUpdate));
    if (path.length === 3 && path[2] === 'push' && method === 'POST') {
      const input = await body(request, C.pushSubscriptionInput);
      return notifications('push.subscribe', { endpoint: input.endpoint, keys: input.keys, userAgent: request.headers.get('user-agent')?.slice(0, 300) ?? null });
    }
    if (path.length === 4 && path[2] === 'push' && path[3] === 'remove' && method === 'POST') return notifications('push.unsubscribe', await body(request, C.pushSubscriptionRemove));
  }
  const billing = (action: string, input: unknown = {}, resourceId: string | null = null, v: number | null = null) => rpc(client, 'studio_billing', { p_action: action, p_id: resourceId, p_body: input, p_version: v, p_expected_actor: boundActor });
  // Remembers that the student was shown the manual Pix of this order (best effort): showing an
  // automatic code later would invite a second payment.
  const keepManualPix = async (payment: C.PaymentDTO) => payment.manualPix ? payment
    : await billing('me.payment.manual', {}, payment.id).catch(() => payment) as unknown as C.PaymentDTO;
  if (path[0] === 'me' && path[1] === 'billing') {
    if (path.length === 2 && method === 'GET') return billing('me.read');
    if (path.length === 3 && path[2] === 'checkout' && method === 'POST') {
      const input = await body(request, C.checkout);
      if (asaasEnabled(asaasConfig())) return billing('me.checkout', input);
      // Without automatic Pix there must be a manual key; the order then keeps the manual code for good.
      if (!(await billing('me.read') as unknown as C.StudentBillingDTO).pix.available) throw new ApiError(409, 'PIX_UNCONFIGURED');
      return keepManualPix(await billing('me.checkout', input) as unknown as C.PaymentDTO);
    }
    if (path.length === 5 && path[2] === 'payments' && path[4] === 'cancel' && method === 'POST') return billing('me.payment.cancel', await emptyBody(request), id(path[3]));
    if (path.length === 3 && path[2] === 'asaas' && method === 'GET') {
      const settings = await rpc<{ cardMaxInstallments: number }>(client, 'studio_asaas_settings', { p_installments: null, p_expected_actor: null });
      const provider = cardProvider(identity.finance === true)?.name;
      return { enabled: !!provider, ...(provider ? { provider } : {}), pixAuto: asaasEnabled(asaasConfig()), cardMaxInstallments: settings.cardMaxInstallments } satisfies C.AsaasConfigDTO;
    }
    if (path.length === 3 && path[2] === 'asaas-pix' && method === 'POST') {
      const config = asaasConfig(); await emptyBody(request);
      if (!asaasEnabled(config)) throw new ApiError(503, 'PAYMENT_PROVIDER_UNCONFIGURED');
      // The Pix code of the student's OWN open order (never creates or replaces an order).
      // payload null = this order stays with the manual Pix.
      const current = () => billing('me.read') as unknown as Promise<C.StudentBillingDTO>;
      const { membership, pix } = await current(); const pending = membership.pending;
      if (!pending) throw new ApiError(409, 'PAYMENT_NOT_PENDING');
      if (pending.manualPix && pix.available) return { payload: null } satisfies C.AsaasPixDTO;
      if (pending.checkoutLinks?.pix) return { payload: pending.checkoutLinks.pix } satisfies C.AsaasPixDTO;
      const manualOr = async (error: unknown) => { if (!pix.available) throw error; await keepManualPix(pending); return { payload: null } satisfies C.AsaasPixDTO; };
      let code: { id: string; payload: string };
      try { code = await createPixCode(config, { amountCents: pending.amountCents, reference: pending.reference }); } catch (error) { return manualOr(error); }
      try { await serviceAsaas().attachPix({ paymentId: pending.id, linkId: code.id, payload: code.payload }); }
      catch (error) {
        // Refused by the database: a code that is not recorded would be paid without freeing the plan.
        if (error instanceof ApiError && error.status < 500) { await deactivatePaymentLinks(config, [code.id], fetch, 'pix'); throw error; }
        // No answer: it may have been recorded, so never delete it here. If it was not, nobody ever sees it.
        const recorded = await current().then(now => now.membership.pending?.checkoutLinks?.pix === code.payload, () => false);
        if (!recorded) return manualOr(error);
      }
      return { payload: code.payload } satisfies C.AsaasPixDTO;
    }
    // Boleto and card, on the page of whoever is on (Asaas or Mercado Pago).
    if (path.length === 3 && path[2] === 'asaas-checkout' && method === 'POST') {
      const provider = cardProvider(identity.finance === true); if (!provider) throw new ApiError(503, 'PAYMENT_PROVIDER_UNCONFIGURED');
      const input = await body(request, C.asaasCheckout);
      // The open order as the student sees it: checking out again could replace it at a new price
      // (e.g. the promotion ended meanwhile). Reuse its link of this method if there is one.
      const { pending } = (await billing('me.read') as unknown as C.StudentBillingDTO).membership;
      const payment = pending?.planId === input.planId ? pending : await billing('me.checkout', { planId: input.planId }) as unknown as C.PaymentDTO;
      const existing = payment.checkoutLinks?.[input.method];
      if (existing && isMercadoPagoUrl(existing) === (provider.name === 'mercadopago')) return { url: existing } satisfies C.AsaasCheckoutDTO;
      const settings = await rpc<{ cardMaxInstallments: number }>(client, 'studio_asaas_settings', { p_installments: null, p_expected_actor: null });
      const plans = `${env().APP_ORIGIN}/aluno/planos`;
      const order = { method: input.method, amountCents: payment.amountCents, planName: payment.planName, reference: payment.reference, maxInstallments: settings.cardMaxInstallments, successUrl: `${plans}?pagamento=${provider.name}` };
      const link = provider.name === 'asaas' ? await createPaymentLink(provider.config, order)
        : await createPreference(provider.config, { ...order, failureUrl: `${plans}?pagamento=nao-concluido`, webhookUrl: `${env().APP_ORIGIN}/api/webhooks/mercadopago` });
      await serviceAsaas().attach({ paymentId: payment.id, linkId: link.id, url: link.url, method: input.method });
      return { url: link.url } satisfies C.AsaasCheckoutDTO;
    }
  }
  if (path[0] === 'reservations') {
    if (path.length === 1 && method === 'POST') return bookingCommand(client, 'reserve', await body(request, C.reservationCreate), key(request), boundActor!);
    if (path.length === 2 && method === 'GET') return read('reservations', id(path[1]));
    if (path.length === 3 && path[2] === 'cancel' && method === 'POST') return afterReservationCancel(await bookingCommand(client, 'cancel', await emptyBody(request), key(request), boundActor!, id(path[1])));
  }
  if (admin) {
    const resource = path[1];
    if (resource === 'session-series' && path.length === 2 && method === 'POST') {
      return rpc(client, 'studio_create_session_series', {
        p_body: await body(request, C.sessionSeriesCreate), p_key: key(request), p_expected_actor: boundActor,
      }, true);
    }
    if (resource === 'billing' && path.length === 3 && path[2] === 'asaas-pix' && method === 'GET') {
      const config = asaasConfig(); const result = (status: C.AsaasPixStatusDTO['status']): C.AsaasPixStatusDTO => ({ status });
      if (!config) return result('off');
      if (!config.webhookToken) return result('no_webhook');
      if (!asaasEnabled(config)) return result('sandbox');
      try { if (!await pixAddressKey(config)) return result('no_key'); } catch { return result('unavailable'); }
      // pixIds only exists after migration 202612250001.
      try { return result((await serviceAsaas().stale()).pixIds ? 'ready' : 'no_database'); } catch { return result('no_database'); }
    }
    if (resource === 'billing' && path.length === 3 && path[2] === 'mercadopago' && method === 'GET') return { status: await mercadoPagoStatus() } satisfies C.MercadoPagoStatusDTO;
    if (resource === 'billing' && path.length === 3 && path[2] === 'installments') {
      if (method === 'GET') return rpc(client, 'studio_asaas_settings', { p_installments: null, p_expected_actor: null });
      if (method === 'PATCH') return rpc(client, 'studio_asaas_settings', { p_installments: (await body(request, C.asaasInstallments)).cardMaxInstallments, p_expected_actor: boundActor });
    }
    if (resource === 'billing' && path.length === 2) {
      if (method === 'GET') return billing('admin.read');
      if (method === 'PATCH') return billing('admin.billing.update', await body(request, C.billingUpdate), null, version(request));
    }
    if (resource === 'plans') {
      if (path.length === 2 && method === 'POST') return billing('admin.plans.create', await body(request, C.planCreate));
      if (path.length === 3 && method === 'PATCH') return billing('admin.plans.update', await body(request, C.planUpdate), id(path[2]), version(request));
    }
    if (resource === 'memberships' && path.length === 2 && method === 'GET') return billing('admin.memberships');
    if (resource === 'pending-accounts') {
      if (path.length === 2 && method === 'GET') return pendingAccounts();
      if (path.length === 4 && path[3] === 'confirm' && method === 'POST') { await emptyBody(request); return confirmPendingAccount(id(path[2]), identity.userId); }
    }
    if (resource === 'payments') {
      if (path.length === 2 && method === 'GET') {
        const search = new URL(request.url).searchParams; const values: Record<string, string> = {};
        for (const [name, value] of search) { if (name in values) throw new ApiError(422, 'INVALID_QUERY'); values[name] = value; }
        const parsed = C.paymentsQuery.safeParse(values); if (!parsed.success) throw new ApiError(422, 'INVALID_QUERY');
        return billing('admin.payments', parsed.data);
      }
      if (path.length === 4 && ['confirm', 'reject'].includes(path[3]) && method === 'POST') return billing(`admin.payments.${path[3]}`, await emptyBody(request), id(path[2]), version(request));
    }
    if (resource === 'settings' && path.length === 2) {
      if (method === 'GET') return read('admin.settings');
      if (method === 'PATCH') return command('admin.settings.update', await body(request, C.settingsUpdate), null, version(request));
    }
    if (resource === 'reservations' || resource === 'attendance') {
      if (path.length === 2 && method === 'GET') return read('admin.reservations', null, parseQuery(request, ['limit', 'offset', 'sessionId', 'studentId', 'history']));
      if (resource === 'reservations' && path.length === 2 && method === 'POST') return bookingCommand(client, 'admin.reserve', await body(request, C.adminReservationCreate), key(request), boundActor!);
      if (resource === 'reservations' && path.length === 3 && method === 'GET') return read('admin.reservations', id(path[2]));
      if (resource === 'reservations' && path.length === 4) {
        if (path[3] === 'cancel' && method === 'POST') return afterReservationCancel(await bookingCommand(client, 'admin.cancel', await emptyBody(request), key(request), boundActor!, id(path[2])));
        if (path[3] === 'attendance' && method === 'PUT') return command('admin.attendance.mark', await body(request, C.attendanceMark), id(path[2]), version(request));
        if (path[3] === 'attendance' && method === 'DELETE') return command('admin.attendance.clear', await emptyBody(request), id(path[2]), version(request));
      }
    }
    if (resource === 'students' && path.length === 4 && path[3] === 'invite' && method === 'POST') {
      await emptyBody(request); const v = version(request);
      const student = await read('admin.students', id(path[2]));
      if (student.version !== v) throw new ApiError(409, 'VERSION_CONFLICT');
      if (student.userId || student.invited || student.archivedAt || typeof student.contactEmail !== 'string') throw new ApiError(409, 'INVITATION_NOT_AVAILABLE');
      const proof = await verifiedSession(client, 'UNAUTHENTICATED');
      if (proof.user.id !== identity.userId) throw new ApiError(409, 'ACTOR_CHANGED');
      await authRateLimit(request, 'invite', student.contactEmail);
      const authAdmin = authAdminClient();
      const { data, error } = await authAdmin.auth.admin.inviteUserByEmail(student.contactEmail, { redirectTo: `${env().APP_ORIGIN}/auth/confirm` });
      if (error?.code === 'email_exists' || error?.code === 'user_already_exists') throw new ApiError(409, 'INVITATION_CONFLICT');
      if (error || !data.user) throw new ApiError(503, 'INVITATION_PROVIDER_FAILED');
      // External delivery and local linkage are not one distributed transaction.
      // If linkage fails, fail closed: operator must reconcile the returned Auth identity privately.
      await rpc(authAdmin, 'studio_auth_bridge', { p_action: 'link_invitation', p_body: { studentId: student.id, userId: data.user.id, version: v, expectedActor: boundActor, requestSessionId: proof.sessionId } });
      return { invited: true, activationRequired: true };
    }
    if (resource === 'students' && path.length === 5 && path[3] === 'invite' && path[4] === 'cancel' && method === 'POST') {
      await emptyBody(request);
      const input = { studentId: id(path[2]), version: version(request), expectedActor: boundActor, requestSessionId: '' };
      const proof = await verifiedSession(client, 'UNAUTHENTICATED');
      if (proof.user.id !== identity.userId) throw new ApiError(409, 'ACTOR_CHANGED');
      input.requestSessionId = proof.sessionId; const authAdmin = authAdminClient();
      // Block the invited account, release its e-mail in Auth, then free the student record.
      // If a step fails the student stays "invited" and the same button finishes the job.
      const { userId } = await rpc<{ userId: string }>(authAdmin, 'studio_auth_bridge', { p_action: 'cancel_invitation', p_body: input });
      await anonymizeAuthIdentity(C.uuid.parse(userId));
      await rpc(authAdmin, 'studio_auth_bridge', { p_action: 'unlink_invitation', p_body: input });
      return { invited: false };
    }
    const schemas: Record<string, { create: z.ZodType; update: z.ZodType }> = {
      students: { create: C.studentCreate, update: C.studentUpdate }, instructors: { create: C.instructorCreate, update: C.instructorUpdate },
      bikes: { create: C.bikeCreate, update: z.union([C.bikeAvailability, C.bikeUpdate]) }, sessions: { create: C.sessionCreate, update: C.sessionUpdate },
    };
    if (schemas[resource]) {
      if (path.length === 2 && method === 'GET') {
        const query = parseQuery(request, resource === 'sessions' ? ['limit', 'offset', 'from', 'to'] : ['limit', 'offset', 'q']);
        if (resource !== 'sessions' && query.q) return rpc(client, 'studio_catalog_search', {
          p_resource: resource, p_term: query.q, p_limit: query.limit ?? 30, p_offset: query.offset ?? 0,
        });
        return read(`admin.${resource}`, null, query);
      }
      if (path.length === 3 && method === 'GET') return read(`admin.${resource}`, id(path[2]));
      if (path.length === 2 && method === 'POST') return command(`admin.${resource}.create`, await body(request, schemas[resource].create));
      if (path.length === 3 && (method === 'PATCH' || method === 'DELETE')) {
        const input = method === 'PATCH' ? await body(request, schemas[resource].update) : null;
        if (resource === 'bikes' && input && typeof input === 'object' && 'unavailable' in input) {
          return rpc(client, 'studio_bike_availability', { p_id: id(path[2]), p_unavailable: (input as { unavailable: boolean }).unavailable, p_version: version(request), p_expected_actor: boundActor }, true);
        }
        const result = method === 'PATCH'
          ? await command(`admin.${resource}.update`, input, id(path[2]), version(request))
          : await command(`admin.${resource}.archive`, await emptyBody(request), id(path[2]), version(request));
        // A cancelled class queued notices in the same transaction: send them now (best effort).
        if (resource === 'sessions' && result.sessionStatus === 'cancelled') await dispatchSoon();
        // A new time (who has a reservation) or more capacity (the waitlist) may have queued notices.
        else if (resource === 'sessions' && method === 'PATCH' && result.sessionStatus === 'published') await dispatchSoon();
        return result;
      }
    }
  }
  throw new ApiError(404, 'NOT_FOUND');
}

export function handle(request: Request, path: string[]) {
  // File downloads (CSV/JSON) answer with the file itself, not { data, requestId }.
  const file = path.join('/');
  if (file === 'admin/reports/export') return reportExportResponse(request);
  if (file === 'me/export') return meExportResponse(request);
  return endpoint(request, () => dispatch(request, path));
}
