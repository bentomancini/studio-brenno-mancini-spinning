import { cronResponse } from '@/lib/server/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Scheduler entry point: pg_cron + pg_net every 5 minutes (POST) or Vercel Cron (GET).
// Requires Authorization: Bearer <NOTIFY_CRON_SECRET | CRON_SECRET>.
export function POST(request: Request) { return cronResponse(request); }
export function GET(request: Request) { return cronResponse(request); }
