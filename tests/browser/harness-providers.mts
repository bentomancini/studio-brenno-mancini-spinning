// TEST ONLY: local stand-ins for Asaas, Mercado Pago, Brevo and the push service, plus a mailbox the
// specs can read. Nothing here leaves this computer (see provider-redirect.mjs).
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export type Mail = { to: string; type: string; subject: string; text: string; link: string | null };
type Asaas = { pix: { id: string; value: number; reference: string; active: boolean }[]; links: { id: string; value: number; reference: string; billingType: string; installments: number; active: boolean }[]; down: boolean };
type MercadoPago = { pages: { id: string; value: number; reference: string; excluded: string[]; installments: number; active: boolean }[]; payments: Record<string, unknown>[] };

/** cards: who opens the boleto and card page (Pix is always Asaas). */
export async function startProviders(cards: 'asaas' | 'mercadopago') {
  const mail: Mail[] = []; const push: { path: string }[] = []; const asaas: Asaas = { pix: [], links: [], down: false }; const mercadoPago: MercadoPago = { pages: [], payments: [] };
  const webhookToken = randomBytes(24).toString('hex'); const mercadoPagoSecret = randomBytes(32).toString('hex'); const cronSecret = randomBytes(24).toString('hex');
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    const send = (status: number, body?: unknown) => { response.statusCode = status; response.end(body === undefined ? undefined : JSON.stringify(body)); };
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    const url = new URL(request.url!, 'http://127.0.0.1:3213'); const path = url.pathname; const id = path.split('/').at(-1)!;
    if (path.startsWith('/push/')) { push.push({ path }); return send(201); }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    if (path === '/brevo/v3/smtp/email') {
      mail.push({ to: body.to[0].email, type: body.tags[0], subject: body.subject, text: body.textContent, link: /https?:\/\/\S+/.exec(body.textContent)?.[0] ?? null });
      return send(201, { messageId: randomUUID() });
    }
    if (path.startsWith('/asaas/')) {
      if (asaas.down) return send(500, {});
      if (!String(request.headers.access_token ?? '').startsWith('$aact_hmlg_')) return send(401, { errors: [{ code: 'invalid_access_token' }] });
      if (path === '/asaas/v3/pix/addressKeys') return send(200, { data: [{ key: 'chave-teste@example.invalid', type: 'EMAIL', status: 'ACTIVE' }, { key: randomUUID(), type: 'EVP', status: 'ACTIVE' }] });
      if (path === '/asaas/v3/pix/qrCodes/static' && request.method === 'POST') {
        const code = { id: `PIXTEST${asaas.pix.length + 1}`, value: body.value, reference: body.externalReference, active: true }; asaas.pix.push(code);
        return send(200, { id: code.id, payload: `00020126580014br.gov.bcb.pix0136${randomUUID()}5204000053039865802BR6304${code.id}` });
      }
      if (path === '/asaas/v3/paymentLinks' && request.method === 'POST') {
        const link = { id: `linktest${asaas.links.length + 1}`, value: body.value, reference: body.externalReference, billingType: body.billingType, installments: body.maxInstallmentCount ?? 1, active: true }; asaas.links.push(link);
        return send(200, { id: link.id, url: `https://sandbox.asaas.com/c/${link.id}` });
      }
      if (request.method === 'DELETE') { const item = [...asaas.pix, ...asaas.links].find(row => row.id === id && row.active); if (!item) return send(404, {}); item.active = false; return send(200, { deleted: true }); }
    }
    if (path.startsWith('/mercadopago/')) {
      if (!String(request.headers.authorization ?? '').startsWith('Bearer APP_USR-')) return send(401, { error: 'invalid_token' });
      if (path === '/mercadopago/users/me') return send(200, { id: 1, tags: ['normal', 'test_user'] });
      if (path === '/mercadopago/checkout/preferences' && request.method === 'POST') {
        const page = { id: `1-page-${mercadoPago.pages.length + 1}`, value: body.items[0].unit_price, reference: body.external_reference, excluded: body.payment_methods.excluded_payment_types.map((item: { id: string }) => item.id), installments: body.payment_methods.installments, active: true }; mercadoPago.pages.push(page);
        return send(201, { id: page.id, init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${page.id}` });
      }
      if (path.startsWith('/mercadopago/checkout/preferences/') && request.method === 'PUT') { const page = mercadoPago.pages.find(row => row.id === id); if (!page) return send(404, {}); page.active = !body.expires; return send(200, { id }); }
      if (path === '/mercadopago/v1/payments/search') return send(200, { results: mercadoPago.payments });
      if (path.startsWith('/mercadopago/v1/payments/')) { const found = mercadoPago.payments.find(row => String(row.id) === id); return found ? send(200, found) : send(404, {}); }
    }
    return send(404, {});
  });
  await new Promise<void>(done => server.listen(3213, '127.0.0.1', done));

  // The link a person receives, taken from the REAL e-mail template of the project.
  async function authMail(to: string, type: 'signup' | 'invite' | 'recovery', token: string, origin: string) {
    const template = await readFile(resolve('supabase/templates', `${type === 'signup' ? 'confirmation' : type}.html`), 'utf8');
    const href = /href="(\{\{ \.SiteURL \}\}[^"]*TokenHash[^"]*)"/.exec(template)?.[1]; if (!href) throw new Error(`No link in the ${type} template`);
    mail.push({ to, type, subject: type, text: template, link: href.replace('{{ .SiteURL }}', origin).replace('{{ .TokenHash }}', token).replaceAll('&amp;', '&') });
  }
  return {
    mail, push, asaas, mercadoPago, authMail, close: () => server.close(), secrets: { webhookToken, cronSecret, mercadoPagoSecret },
    env: {
      NODE_OPTIONS: `--import ${pathToFileURL(resolve('tests/browser/provider-redirect.mjs')).href}`,
      ASAAS_API_KEY: `aact_hmlg_${'t'.repeat(40)}`, ASAAS_WEBHOOK_TOKEN: webhookToken, ASAAS_BOLETO_CARD: cards === 'asaas' ? 'on' : '',
      ...(cards === 'mercadopago' ? { MERCADOPAGO_ACCESS_TOKEN: `APP_USR-${'0'.repeat(40)}`, MERCADOPAGO_WEBHOOK_SECRET: mercadoPagoSecret, MERCADOPAGO_BOLETO_CARD: 'on' } : {}), BREVO_API_KEY: 'test-brevo-placeholder-key', NOTIFY_CRON_SECRET: cronSecret,
    },
  };
}
