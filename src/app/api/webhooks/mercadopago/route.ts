import { mercadoPagoWebhookResponse } from '@/lib/server/mercadopago-webhook';
import { dispatchSoon } from '@/lib/server/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 20;

// Mercado Pago webhook (payments). Requires the "x-signature" header made with MERCADOPAGO_WEBHOOK_SECRET.
export function POST(request: Request) { return mercadoPagoWebhookResponse(request, { afterPaid: () => dispatchSoon(3000) }); }
