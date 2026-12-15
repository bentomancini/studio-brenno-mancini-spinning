import { asaasWebhookResponse } from '@/lib/server/asaas';
import { dispatchSoon } from '@/lib/server/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

// Asaas webhook (cobranças). Requires the "asaas-access-token" header equal to ASAAS_WEBHOOK_TOKEN.
export function POST(request: Request) { return asaasWebhookResponse(request, { afterPaid: () => dispatchSoon(3000) }); }
