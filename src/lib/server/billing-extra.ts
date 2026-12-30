import 'server-only';
import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { z } from 'zod';
import * as C from '@/contracts';
import { authenticated } from '@/modules/identity/service';
import { ApiError, databaseError } from './errors';
import { env } from './env';
import { body, endpoint, privateHeaders, version } from './http';

// Business codes of the RPCs of 202612110001 (errors.ts keeps the older list).
// Only an exact (status, code) pair from the database is passed through.
const extraCodes = new Map<string, number>([
  ['PAYMENT_IN_USE', 409], ['PAYMENT_NOT_PAID', 409], ['STUDENT_INACTIVE', 409],
  ['CANNOT_ANONYMIZE_SELF', 409], ['CANNOT_ANONYMIZE_ADMIN', 409],
  // 202612290003 (shared-classes.ts).
  ['PACK_NOT_SHAREABLE', 409], ['RECIPIENT_NOT_FOUND', 404], ['RECIPIENT_IS_SELF', 409], ['NOT_ENOUGH_CLASSES', 409],
]);
export async function extraRpc<T = Record<string, unknown>>(client: SupabaseClient, name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await client.rpc(name, args);
  if (!error) return data as T;
  const status = /^PT\d{3}$/.test(error.code ?? '') ? Number(error.code.slice(2)) : 0;
  if (error.message && extraCodes.get(error.message) === status) throw new ApiError(status, error.message);
  throw databaseError(error);
}

export const NOT_HANDLED = Symbol('not-handled');
export type RouteContext = { request: Request; path: string[]; method: string; client: SupabaseClient; boundActor: string | null; finance: boolean };

export function strictQuery<T extends z.ZodType>(request: Request, schema: T): z.output<T> {
  const values: Record<string, string> = {};
  for (const [name, value] of new URL(request.url).searchParams) {
    if (name in values) throw new ApiError(422, 'INVALID_QUERY');
    values[name] = value;
  }
  const parsed = schema.safeParse(values);
  if (!parsed.success) throw new ApiError(422, 'INVALID_QUERY');
  return parsed.data;
}

/** The month as a teacher sees it: classes and students, nothing about money (the database already leaves it out). */
export function withoutFinance(report: C.MonthReportDTO): C.ClassReportDTO {
  const { month, activeStudents, newStudents, classesHeld, reservationsConfirmed, attendancePresent, attendanceAbsent, occupancyPct } = report;
  return { month, activeStudents, newStudents, classesHeld, reservationsConfirmed, attendancePresent, attendanceAbsent, occupancyPct };
}

// POST /admin/payments, POST /admin/payments/:id/void, GET /admin/payments/reviews,
// POST /admin/payments/reviews/:eventId/resolve, GET /admin/reports/month.
export async function billingExtraRoute({ request, path, method, client, boundActor, finance }: RouteContext): Promise<unknown> {
  if (path[0] !== 'admin') return NOT_HANDLED;
  const payments = (action: string, input: unknown, id: string | null, key: string | null, v: number | null) =>
    extraRpc<C.ManualPaymentResultDTO>(client, 'studio_payments_admin', { p_action: action, p_id: id, p_body: input, p_key: key, p_version: v, p_expected_actor: boundActor });
  if (path[1] === 'payments' && path.length === 2 && method === 'POST') {
    const key = C.operationKey.parse(request.headers.get('idempotency-key') ?? '');
    return payments('admin.payments.create', await body(request, C.manualPaymentCreate), null, key, null);
  }
  if (path[1] === 'payments' && path.length === 4 && path[3] === 'void' && method === 'POST') {
    const id = C.uuid.parse(path[2]); const v = version(request);
    return payments('admin.payments.void', await body(request, C.paymentVoid), id, null, v);
  }
  if (path[1] === 'payments' && path[2] === 'reviews') {
    if (path.length === 3 && method === 'GET') {
      const { data, error } = await client.rpc('studio_payment_reviews', { p_action: 'list' });
      // Before migration 202612260002 there is nothing to list.
      if (error?.code === 'PGRST202') return { items: [] } satisfies C.PaymentReviewsDTO;
      if (error) throw databaseError(error);
      return data as C.PaymentReviewsDTO;
    }
    if (path.length === 5 && path[4] === 'resolve' && method === 'POST') {
      if (!/^[\w-]{1,100}$/.test(path[3])) throw new ApiError(404, 'NOT_FOUND');
      if (request.body) await body(request, C.empty);
      return extraRpc(client, 'studio_payment_reviews', { p_action: 'resolve', p_event: path[3], p_expected_actor: boundActor });
    }
  }
  if (path[1] === 'reports' && path.length === 3 && path[2] === 'month' && method === 'GET') {
    const report = await extraRpc<C.MonthReportDTO>(client, 'studio_reports', { p_action: 'month', p_body: strictQuery(request, C.reportMonthQuery) });
    return finance ? report : withoutFinance(report);
  }
  return NOT_HANDLED;
}

// Files (CSV/JSON) for download: same private headers; errors in the usual JSON shape.
type DownloadFile = { body: string; contentType: string; filename: string };
export async function download(request: Request, produce: () => Promise<DownloadFile>): Promise<Response> {
  const requestId = randomUUID();
  try {
    if (request.method !== 'GET') throw new ApiError(405, 'METHOD_NOT_ALLOWED');
    const file = await produce();
    return new Response(file.body, { status: 200, headers: {
      ...privateHeaders(requestId), 'Content-Type': file.contentType, 'Content-Disposition': `attachment; filename="${file.filename}"`,
    } });
  } catch (cause) {
    return endpoint(request, () => Promise.reject(cause));
  }
}

// CSV for Brazilian spreadsheets: UTF-8 BOM, ';' separator, decimal comma, CRLF.
export function csvCell(value: string | number | null | undefined): string {
  let text = value === null || value === undefined ? '' : String(value);
  // Formula injection: text that a spreadsheet would run (=, +, -, @, tab, CR) is kept as text.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export function toCsv(header: string[], rows: (string | number | null | undefined)[][]): string {
  return `\uFEFF${[header, ...rows].map(row => row.map(csvCell).join(';')).join('\r\n')}\r\n`;
}
export const csvMoney = (cents: number) => (cents / 100).toFixed(2).replace('.', ',');

type PaymentRow = { date: string; studentName: string; planName: string; method: C.PaymentMethod; amountCents: number; status: C.PaymentStatus; reference: string; note: string | null };
type ReservationRow = { date: string; time: string; title: string; studentName: string; bike: string | null; status: 'confirmed' | 'cancelled'; attendance: 'unmarked' | 'present' | 'absent' };
export function paymentsCsv(items: PaymentRow[]) {
  return toCsv(['data', 'aluno', 'plano', 'forma', 'valor', 'status', 'referencia', 'observacao'], items.map(p => [
    p.date, p.studentName, p.planName, C.paymentMethodLabels[p.method] ?? p.method, csvMoney(p.amountCents),
    C.paymentStatusLabels[p.status] ?? p.status, p.reference, p.note,
  ]));
}
export function reservationsCsv(items: ReservationRow[]) {
  return toCsv(['data_aula', 'hora', 'aula', 'aluno', 'bike', 'status', 'presenca'], items.map(r => [
    r.date, r.time, r.title, r.studentName, r.bike, r.status === 'confirmed' ? 'Confirmada' : 'Cancelada',
    r.attendance === 'present' ? 'Presente' : r.attendance === 'absent' ? 'Faltou' : '',
  ]));
}

// GET /admin/reports/export?kind=payments|reservations&from=YYYY-MM-DD&to=YYYY-MM-DD
export function reportExportResponse(request: Request) {
  return download(request, async () => {
    const { client, identity } = await authenticated(true);
    if (!identity.finance) throw new ApiError(403, 'FORBIDDEN'); // Reports are only for the owners.
    const query = strictQuery(request, C.reportExportQuery);
    const result = await extraRpc<{ items: unknown[] }>(client, 'studio_reports', { p_action: `export.${query.kind}`, p_body: { from: query.from, to: query.to } });
    const csv = query.kind === 'payments' ? paymentsCsv(result.items as PaymentRow[]) : reservationsCsv(result.items as ReservationRow[]);
    return { body: csv, contentType: 'text/csv; charset=utf-8', filename: `studio-${query.kind}-${query.from}-${query.to}.csv` };
  });
}

// GET /api/v1/public/info: no login, no cookies, no personal data, cacheable for 60 s.
type PublicInfoClient = { rpc: (name: 'studio_public_info') => PromiseLike<{ data: unknown; error: unknown }> };
function anonymousClient(): PublicInfoClient {
  const config = env();
  return createClient(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store', signal: init?.signal ?? AbortSignal.timeout(10000) }) },
  });
}
export async function publicInfoResponse(client: () => PublicInfoClient = anonymousClient): Promise<Response> {
  const requestId = randomUUID();
  try {
    const { data, error } = await client().rpc('studio_public_info');
    if (error || !data || typeof data !== 'object') throw new ApiError(503, 'SERVICE_UNAVAILABLE');
    const raw = data as Omit<C.PublicInfoDTO, 'studio'>;
    // Explicit allowlist of top-level blocks.
    const info: C.PublicInfoDTO = { studio: C.PUBLIC_STUDIO, policies: raw.policies, plans: raw.plans ?? [], nextClasses: raw.nextClasses ?? [] };
    return Response.json({ data: info, requestId }, { status: 200, headers: { 'Cache-Control': 'public, max-age=60', 'X-Request-Id': requestId } });
  } catch {
    console.error(JSON.stringify({ requestId, code: 'PUBLIC_INFO_UNAVAILABLE' }));
    return Response.json({ error: { code: 'SERVICE_UNAVAILABLE', requestId } }, { status: 503, headers: { 'Cache-Control': 'no-store, max-age=0', 'X-Request-Id': requestId } });
  }
}
