import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { confirmation } from '@/contracts';
import { endpoint, assertOrigin, privateHeaders, limitedText } from '@/lib/server/http';
import { serverClient, clearAuthCookies } from '@/lib/server/supabase';
import { ApiError } from '@/lib/server/errors';
import { authRateLimit, establish, grantRecovery } from '@/modules/identity/service';
import { authDocument } from '@/lib/server/auth-document';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Input is restricted to an HTML-safe alphabet.
const confirmForm = (input: { tokenHash: string; type: string }, label: string) => `<form method="post" action="/auth/confirm"><input type="hidden" name="tokenHash" value="${input.tokenHash}"><input type="hidden" name="type" value="${input.type}"><button type="submit">${label}</button></form>`;
export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const parsed = confirmation.safeParse({ tokenHash: params.get('token_hash'), type: params.get('type') });
  const requestId = randomUUID();
  if (!parsed.success) return authDocument(requestId, 'Link inválido', 'Este link é inválido ou está incompleto. Solicite um novo link.', 422);
  // GET does NOT consume email tokens.
  return authDocument(requestId, 'Confirme seu acesso', 'Falta só um toque: use o botão abaixo para confirmar que este e-mail é seu.', 200, confirmForm(parsed.data, 'Confirmar acesso'));
}
export async function POST(request: Request) {
  let next = 'authenticated'; let again = '';
  const response = await endpoint(request, async () => {
    assertOrigin(request);
    if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) throw new ApiError(415, 'FORM_REQUIRED');
    const text = await limitedText(request, 4096);
    const form = new URLSearchParams(text);
    const input = confirmation.parse(Object.fromEntries(form));
    if (input.type !== 'signup') next = input.type === 'invite' ? 'invite_verified' : 'recovery_verified';
    again = confirmForm(input, 'Tentar de novo');
    await authRateLimit(request, 'confirm');
    // An invited student has no password yet: same one-use grant as a recovery, to create it.
    const scope = input.type === 'signup' ? 'normal' : 'recovery'; const client = await serverClient(scope);
    const { error } = await client.auth.verifyOtp({ token_hash: input.tokenHash, type: input.type });
    if (error?.status === 429) throw new ApiError(429, 'RATE_LIMITED');
    if (error) {
      console.error('[auth/confirm] verifyOtp failed');
      await clearAuthCookies(scope);
      throw new ApiError(401, 'CONFIRMATION_INVALID');
    }
    if (scope === 'recovery') {
      try {
        await grantRecovery(client);
      } catch (error) {
        console.error('[auth/confirm] grantRecovery failed');
        throw error;
      }
      return { recoveryVerified: true, nextAction: 'POST /api/v1/auth/reset-password' };
    }
    return establish(client);
  });
  if (response.ok) {
    const res = new NextResponse(null, { status: 303, headers: { ...privateHeaders(randomUUID()), Location: `/auth/result?status=${next}` } });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const sc of setCookies) res.headers.append('Set-Cookie', sc);
    return res;
  }
  // Too many people at once: the link was not used, so the same button works in a while.
  if (response.status === 429) return authDocument(randomUUID(), 'Espere um minuto', 'Muita gente está confirmando agora. Seu link continua valendo: espere um minuto e toque no botão abaixo.', 429, again);
  return authDocument(randomUUID(), response.status >= 500 ? 'Validação indisponível' : 'Não foi possível confirmar o acesso', response.status >= 500 ? 'Não foi possível validar este link agora. Solicite um novo link antes de tentar novamente.' : 'Este link venceu ou já foi usado. Se você já confirmou antes, é só entrar com seu e-mail e senha. Se não, peça um link novo.', response.status);
}
