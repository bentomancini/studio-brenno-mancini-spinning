import { afterAll, beforeAll, expect, test } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

// Supabase-like run of ALL migrations as a NON-superuser "postgres" (CREATEROLE,
// BYPASSRLS, LOGIN), with Auth tables owned by a separate auth admin, as in the
// managed platform. Guards the ownership migration against superuser-only DDL.
const password = randomBytes(16).toString('hex');
let engine: EmbeddedPostgres; let folder: string; let port: number;
async function client(user: string, pass: string) {
  const c = new Client({ host: '127.0.0.1', port, user, password: pass, database: 'managed' });
  await c.connect(); await c.query("set statement_timeout='30s'"); return c;
}

beforeAll(async () => {
  const base = process.platform === 'win32' ? join(tmpdir(), 'opencode') : tmpdir();
  await mkdir(base, { recursive: true }); folder = await mkdtemp(join(base, 'studio-managed-'));
  const server = createServer(); await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port; await new Promise<void>(r => server.close(() => r()));
  engine = new EmbeddedPostgres({ databaseDir: join(folder, 'data'), port, user: 'superadmin', password, persistent: false, createPostgresUser: false, authMethod: 'scram-sha-256', initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'listen_addresses=127.0.0.1', '-c', 'timezone=UTC'], onLog: () => {}, onError: () => {} });
  await engine.initialise(); await engine.start(); await engine.createDatabase('managed');
  const root = await client('superadmin', password);
  try {
    await root.query(`create role postgres login createrole bypassrls nosuperuser password '${password}'`);
    await root.query('create role supabase_auth_admin nologin');
    // As in Supabase, postgres owns the database (and so the public schema via pg_database_owner).
    await root.query('alter database managed owner to postgres');
    // Auth contract owned by the auth admin; postgres gets read with grant option, like Supabase.
    const auth = (await readFile(resolve('tests/helpers/auth-schema.sql'), 'utf8'));
    await root.query(auth);
    // Earlier migrations ran in production when postgres could manage Auth
    // triggers; give it that while replaying them, then lock Auth down below.
    await root.query(`alter schema auth owner to postgres; alter table auth.users owner to postgres; alter table auth.sessions owner to postgres;
      grant anon, authenticated, service_role to postgres with admin option`);
  } finally { await root.end(); }
});
afterAll(async () => { try { await engine?.stop(); } finally { if (folder) await rm(folder, { recursive: true, force: true }); } });

test('all migrations apply as a non-superuser and hand objects to studio_owner', async () => {
  const pg = await client('postgres', password);
  try {
    expect((await pg.query('select rolsuper from pg_roles where rolname = current_user')).rows[0].rolsuper).toBe(false);
    await pg.query("insert into auth.users(id,email) values (gen_random_uuid(),'a@example.invalid'),(gen_random_uuid(),'b@example.invalid')");
    const ownerMigration = '202611300001_restrict_function_owner.sql';
    for (const name of (await readdir(resolve('supabase/migrations'))).filter(n => n.endsWith('.sql') && n !== ownerMigration).sort()) {
      try { await pg.query(await readFile(resolve('supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`${name}: ${(error as Error).message}`, { cause: error }); }
    }
    // Today's managed platform: Auth belongs to its own admin; postgres keeps read with grant option.
    const root = await client('superadmin', password);
    try {
      await root.query(`alter schema auth owner to supabase_auth_admin;
        alter table auth.users owner to supabase_auth_admin; alter table auth.sessions owner to supabase_auth_admin;
        alter function auth.uid() owner to supabase_auth_admin; alter function auth.jwt() owner to supabase_auth_admin;
        grant usage on schema auth to postgres with grant option;
        grant select on auth.users, auth.sessions to postgres with grant option;
        grant execute on function auth.uid(), auth.jwt() to postgres with grant option`);
      if (process.env.MANAGED_AUTH_RLS === '1') await root.query('alter table auth.users enable row level security; alter table auth.sessions enable row level security');
    } finally { await root.end(); }
    try { await pg.query(await readFile(resolve('supabase/migrations', ownerMigration), 'utf8')); }
    catch (error) { throw new Error(`${ownerMigration}: ${(error as Error).message}`, { cause: error }); }
    const notOwned = await pg.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where (n.nspname='app_private' or (n.nspname='public' and p.proname like 'studio\\_%')) and pg_get_userbyid(p.proowner) <> 'studio_owner'`);
    expect(notOwned.rows).toEqual([]);
    expect((await pg.query("select rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname='studio_owner'")).rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: false });
    // Re-running is safe (idempotent).
    await pg.query(await readFile(resolve('supabase/migrations/202611300001_restrict_function_owner.sql'), 'utf8'));
  } finally { await pg.end(); }
});
