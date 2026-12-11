import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as C from '@/contracts';
import { anonymizeAuthIdentity, authenticated } from '@/modules/identity/service';
import { body, version } from './http';
import { download, extraRpc, NOT_HANDLED, type RouteContext } from './billing-extra';

const privacyRpc = <T>(client: SupabaseClient, action: string, input: unknown = {}, id: string | null = null, v: number | null = null, actor: string | null = null) =>
  extraRpc<T>(client, 'studio_privacy', { p_action: action, p_id: id, p_body: input, p_version: v, p_expected_actor: actor });

// Extra fields of GET/PATCH /me.
export function termsOf(client: SupabaseClient) { return privacyRpc<C.TermsDTO>(client, 'me.terms'); }

// POST /me/terms, POST /admin/students/:id/anonymize.
export async function privacyRoute({ request, path, method, client, boundActor }: RouteContext): Promise<unknown> {
  if (path.length === 2 && path[0] === 'me' && path[1] === 'terms' && method === 'POST') {
    return privacyRpc<C.TermsDTO>(client, 'me.terms.accept', await body(request, C.termsAccept), null, null, boundActor);
  }
  if (path.length === 4 && path[0] === 'admin' && path[1] === 'students' && path[3] === 'anonymize' && method === 'POST') {
    const id = C.uuid.parse(path[2]); const v = version(request);
    const input = await body(request, C.anonymizeStudent);
    // Database first: the account is blocked and the personal data is gone even if the Auth step fails.
    const result = await privacyRpc<{ anonymized: boolean; accounts: string[] }>(client, 'admin.students.anonymize', input, id, v, boundActor);
    // Repeating the request finishes this step (the database part is idempotent).
    for (const account of result.accounts ?? []) await anonymizeAuthIdentity(C.uuid.parse(account));
    return { anonymized: true } satisfies C.AnonymizeResultDTO;
  }
  return NOT_HANDLED;
}

// GET /me/export: only the caller's own data, as a JSON file.
export function meExportResponse(request: Request) {
  return download(request, async () => {
    const { client } = await authenticated(false);
    const data = await privacyRpc<C.MyDataExportDTO>(client, 'me.export');
    return { body: JSON.stringify(data, null, 2), contentType: 'application/json; charset=utf-8', filename: 'meus-dados-studio.json' };
  });
}
