import { afterEach, expect, test, vi } from 'vitest';
import { healthResponse } from '@/lib/server/health';
import { GET } from '@/app/api/health/route';

afterEach(() => vi.unstubAllEnvs());
const fake = (result: { data: unknown; error: unknown } | Error) => () => ({
  rpc: async () => { if (result instanceof Error) throw result; return result; },
});

test('healthy database answers 200 {ok:true} without caching', async () => {
  const response = await healthResponse(fake({ data: { ok: true, at: '2026-12-10T00:00:00Z' }, error: null }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  expect(response.headers.get('Cache-Control')).toContain('no-store');
});

test('database errors become 503 without internal details', async () => {
  for (const client of [fake({ data: null, error: { message: 'relation secret does not exist', code: '42P01' } }), fake(new Error('connect ECONNREFUSED 10.0.0.1')), fake({ data: { ok: false }, error: null })]) {
    const response = await healthResponse(client);
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false });
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  }
});

test('missing configuration is reported as 503 by the route', async () => {
  vi.stubEnv('APP_ENV', ''); vi.stubEnv('SUPABASE_URL', ''); vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', '');
  const response = await GET();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ok: false });
});
