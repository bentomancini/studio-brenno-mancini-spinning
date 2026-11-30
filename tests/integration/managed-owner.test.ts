import { expect, test } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

// Supabase-like replay of ALL migrations as a NON-superuser "postgres"
// (CREATEROLE, BYPASSRLS, LOGIN) that owns the database. Earlier migrations ran
// when postgres could manage Auth triggers; afterwards Auth belongs to its own
// admin role, as on the managed platform today.
const OWNER_MIGRATION = '202611300001_restrict_function_owner.sql';

async function managedReplay(authRls: boolean) {
  const password = randomBytes(16).toString('hex');
  const base = process.platform === 'win32' ? join(tmpdir(), 'opencode') : tmpdir();
  await mkdir(base, { recursive: true }); const folder = await mkdtemp(join(base, 'studio-managed-'));
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port; await new Promise<void>(r => server.close(() => r()));
  const engine = new EmbeddedPostgres({ databaseDir: join(folder, 'data'), port, user: 'superadmin', password, persistent: false, createPostgresUser: false, authMethod: 'scram-sha-256', initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'timezone=UTC'], onLog: () => {}, onError: () => {} });
  const connect = async (user: string) => { const c = new Client({ host: '127.0.0.1', port, user, password, database: 'managed' }); await c.connect(); await c.query("set statement_timeout='30s'"); return c; };
  try {
    await engine.initialise(); await engine.start(); await engine.createDatabase('managed');
    const root = await connect('superadmin');
    try {
      await root.query(`create role postgres login createrole bypassrls nosuperuser password '${password}'`);
      await root.query('create role supabase_auth_admin nologin; alter database managed owner to postgres');
      await root.query(await readFile(resolve('tests/helpers/auth-schema.sql'), 'utf8'));
      await root.query(`alter schema auth owner to postgres; alter table auth.users owner to postgres; alter table auth.sessions owner to postgres;
        grant anon, authenticated, service_role to postgres with admin option`);
    } finally { await root.end(); }

    const pg = await connect('postgres');
    try {
      expect((await pg.query('select rolsuper from pg_roles where rolname = current_user')).rows[0].rolsuper).toBe(false);
      await pg.query("insert into auth.users(id,email) values (gen_random_uuid(),'a@example.invalid'),(gen_random_uuid(),'b@example.invalid')");
      for (const name of (await readdir(resolve('supabase/migrations'))).filter(n => n.endsWith('.sql') && n !== OWNER_MIGRATION).sort()) {
        try { await pg.query(await readFile(resolve('supabase/migrations', name), 'utf8')); }
        catch (error) { throw new Error(`${name}: ${(error as Error).message}`, { cause: error }); }
      }
      const admin = await connect('superadmin');
      try {
        await admin.query(`alter schema auth owner to supabase_auth_admin;
          alter table auth.users owner to supabase_auth_admin; alter table auth.sessions owner to supabase_auth_admin;
          alter function auth.uid() owner to supabase_auth_admin; alter function auth.jwt() owner to supabase_auth_admin;
          grant usage on schema auth to postgres with grant option;
          grant select on auth.users, auth.sessions to postgres with grant option;
          grant execute on function auth.uid(), auth.jwt() to postgres with grant option`);
        if (authRls) await admin.query('alter table auth.users enable row level security; alter table auth.sessions enable row level security');
      } finally { await admin.end(); }
      const notices: string[] = []; pg.on('notice', notice => notices.push(notice.message ?? ''));
      const sql = await readFile(resolve('supabase/migrations', OWNER_MIGRATION), 'utf8');
      await pg.query(sql); await pg.query(sql); // applies cleanly, twice (idempotent)
      const owners = await pg.query<{ owner: string; n: string }>(`select pg_get_userbyid(p.proowner) owner, count(*) n from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname='app_private' or (n.nspname='public' and p.proname like 'studio\\_%') group by 1`);
      const role = await pg.query("select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname='studio_owner'");
      return { owners: owners.rows.map(row => row.owner), role: role.rows[0] ?? null, notices };
    } finally { await pg.end(); }
  } finally { try { await engine.stop(); } finally { await rm(folder, { recursive: true, force: true }); } }
}

test('without Auth RLS, a non-superuser hands every definer object to the restricted studio_owner', async () => {
  const result = await managedReplay(false);
  expect(result.owners).toEqual(['studio_owner']);
  expect(result.role).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: false });
});

test('with Auth RLS owned by the auth admin (managed Supabase), it changes nothing and explains why', async () => {
  const result = await managedReplay(true);
  expect(result.owners).toEqual(['postgres']);
  expect(result.role).toBeNull();
  expect(result.notices.some(message => message.includes('restrict_function_owner skipped'))).toBe(true);
});
