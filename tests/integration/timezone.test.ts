import { afterAll, beforeAll, expect, test } from 'vitest';
import { TestPostgres } from '../helpers/postgres';

// pg_timezone_names reads every zone file on each lookup. Repeated validation of
// the same zone inside one transaction (weekly series) must not repeat it, or a
// 52-class series exceeds the Supabase statement timeout (8 s).
const db = new TestPostgres();
beforeAll(async () => { await db.start(); });
afterAll(async () => { await db.stop(); });

test('a zone is validated once per transaction and invalid zones are still rejected', async () => {
  await db.dba(async c => {
    await c.query('begin');
    try {
      await c.query("select app_private.require_timezone('America/Sao_Paulo')");
      const started = performance.now();
      for (let i = 0; i < 52; i++) await c.query("select app_private.require_timezone('America/Sao_Paulo')");
      expect(performance.now() - started).toBeLessThan(1500);
    } finally { await c.query('rollback'); }
    // The memo is transaction-local: a new transaction validates again.
    expect((await c.query("select current_setting('studio.validated_timezone', true) v")).rows[0].v ?? '').toBe('');
    await expect(c.query("select app_private.require_timezone('Not/AZone')")).rejects.toMatchObject({ code: 'PT422', message: 'INVALID_TIMEZONE' });
    await expect(c.query('select app_private.require_timezone(null)')).rejects.toMatchObject({ code: 'PT422', message: 'INVALID_TIMEZONE' });
  });
});

test('the security-definer code is owned by the restricted studio_owner role', async () => {
  const owners = await db.rows<{ name: string; owner: string }>(`
    select p.proname as name, pg_get_userbyid(p.proowner) as owner from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname = 'app_private' or (n.nspname = 'public' and p.proname like 'studio\\_%')) and p.prokind = 'f'`);
  expect(owners.length).toBeGreaterThan(20);
  expect(owners.filter(row => row.owner !== 'studio_owner')).toEqual([]);
  const tables = await db.rows<{ owner: string }>("select pg_get_userbyid(c.relowner) owner from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'app_private' and c.relkind = 'r'");
  expect(tables.every(row => row.owner === 'studio_owner')).toBe(true);
  const members = await db.rows<{ rolname: string }>("select rolname from pg_roles where rolname in ('anon','authenticated','service_role') and pg_has_role(rolname, 'studio_owner', 'member')");
  expect(members).toEqual([]);
});
