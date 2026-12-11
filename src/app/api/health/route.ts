import { healthResponse } from '@/lib/server/health';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Public liveness probe (also the daily Vercel Cron that keeps Supabase awake).
export function GET() { return healthResponse(); }
