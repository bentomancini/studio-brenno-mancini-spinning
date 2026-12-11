import { publicInfoResponse } from '@/lib/server/billing-extra';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Public (no login, no cookies): Studio contact, rules, active plans and next classes.
export function GET() { return publicInfoResponse(); }
