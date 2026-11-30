-- Least privilege for the Studio's SECURITY DEFINER code (security review 2026-11-07, SEC-01).
--
-- Until now every private object and RPC belonged to the role that ran the
-- migrations (postgres in Supabase), so SECURITY DEFINER code ran with that
-- role's broad rights. This moves them to studio_owner: a NOLOGIN role with no
-- superuser, no BYPASSRLS and read-only access to the few Auth columns the
-- session guards need.
--
-- Safety: everything runs in ONE transaction. Before committing, the final
-- block impersonates studio_owner and proves it still sees every Auth user and
-- session row and can resolve the caller identity. If the managed database
-- refuses any statement, or the check fails, NOTHING is applied and logins keep
-- working exactly as before.
--
-- Idempotent: it can be run again, e.g. after a later migration creates new
-- private objects as postgres; it reassigns them to studio_owner.
begin;

-- Create the role only when missing. An existing role is never ALTERed: in
-- managed Supabase, postgres is not a superuser and cannot change role
-- attributes. A pre-existing role with excess privileges aborts the migration.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'studio_owner') then
    create role studio_owner nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
  elsif exists (select 1 from pg_roles where rolname = 'studio_owner'
    and (rolsuper or rolbypassrls or rolcanlogin or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'studio_owner already exists with excess privileges (superuser, bypassrls, login, createrole, createdb or replication). Drop or fix it as a superuser first; nothing was applied.';
  end if;
end $$;

-- The migrating role must be a member to hand objects over (ALTER ... OWNER).
-- The API roles must NEVER be members of the owner.
-- PostgreSQL 16+: the creator of a role only gets ADMIN on it, not SET. ALTER
-- ... OWNER TO and the self-check below need SET, so grant it explicitly.
do $$ begin
  if current_setting('server_version_num')::integer >= 160000 then
    if not pg_has_role(current_user, 'studio_owner', 'SET') then
      execute format('grant studio_owner to %I with set true, inherit false', current_user);
    end if;
  elsif not pg_has_role(current_user, 'studio_owner', 'member') then
    execute format('grant studio_owner to %I', current_user);
  end if;
end $$;

grant usage on schema app_private, public to studio_owner;
-- ALTER ... OWNER requires the new owner to have CREATE on the object's schema.
-- Granted only for the hand-over and revoked again at the end.
grant create on schema app_private, public to studio_owner;

-- Auth: read-only access to exactly the columns used by the guards, plus the
-- identity helpers. Only granted when missing, so the managed Auth schema is
-- touched as little as possible.
do $$
declare col text;
begin
  if not has_schema_privilege('studio_owner', 'auth', 'usage') then execute 'grant usage on schema auth to studio_owner'; end if;
  foreach col in array array['id','email','email_confirmed_at','raw_user_meta_data'] loop
    if not has_column_privilege('studio_owner', 'auth.users', col, 'select') then
      execute format('grant select (%I) on auth.users to studio_owner', col);
    end if;
  end loop;
  foreach col in array array['id','user_id','not_after','created_at'] loop
    if not has_column_privilege('studio_owner', 'auth.sessions', col, 'select') then
      execute format('grant select (%I) on auth.sessions to studio_owner', col);
    end if;
  end loop;
  if not has_function_privilege('studio_owner', 'auth.uid()', 'execute') then execute 'grant execute on function auth.uid() to studio_owner'; end if;
  if not has_function_privilege('studio_owner', 'auth.jwt()', 'execute') then execute 'grant execute on function auth.jwt() to studio_owner'; end if;
  -- Where Auth tables enforce RLS, studio_owner (NOBYPASSRLS) needs a read policy.
  if (select relrowsecurity from pg_class where oid = 'auth.users'::regclass)
    and not exists (select 1 from pg_policies where schemaname = 'auth' and tablename = 'users' and policyname = 'studio_owner_read') then
    execute 'create policy studio_owner_read on auth.users for select to studio_owner using (true)';
  end if;
  if (select relrowsecurity from pg_class where oid = 'auth.sessions'::regclass)
    and not exists (select 1 from pg_policies where schemaname = 'auth' and tablename = 'sessions' and policyname = 'studio_owner_read') then
    execute 'create policy studio_owner_read on auth.sessions for select to studio_owner using (true)';
  end if;
end $$;

-- Hand over every private table, sequence and function, and the public RPCs.
-- Existing grants (e.g. EXECUTE to authenticated) are preserved by PostgreSQL.
do $$
declare r record;
begin
  for r in select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app_private' and c.relkind in ('r','p','S','v','m') and pg_get_userbyid(c.relowner) <> 'studio_owner'
      -- Identity/serial sequences follow their table's owner automatically.
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype in ('a','i'))
  loop
    execute format('alter %s app_private.%I owner to studio_owner',
      case r.relkind when 'S' then 'sequence' when 'v' then 'view' when 'm' then 'materialized view' else 'table' end, r.relname);
  end loop;
  for r in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where pg_get_userbyid(p.proowner) <> 'studio_owner' and p.prokind = 'f'
      and (n.nspname = 'app_private' or (n.nspname = 'public' and p.proname like 'studio\_%'))
  loop
    execute format('alter function %s owner to studio_owner', r.sig);
  end loop;
end $$;

-- No ALTER DEFAULT PRIVILEGES for studio_owner: it is NOLOGIN and never creates
-- objects. New objects are created by postgres (whose defaults the first
-- migration already closed) and handed over by re-running this migration.

revoke create on schema app_private, public from studio_owner;

-- Self-check, still inside the transaction. Any failure rolls everything back.
do $$
declare users_all bigint; sessions_all bigint; users_owner bigint; sessions_owner bigint; bad text;
begin
  select string_agg(rolname, ', ') into bad from pg_roles
  where rolname in ('anon','authenticated','service_role') and pg_has_role(rolname, 'studio_owner', 'member');
  if bad is not null then raise exception 'API roles must not be members of studio_owner: %', bad; end if;
  if exists (select 1 from pg_roles where rolname = 'studio_owner' and (rolsuper or rolbypassrls or rolcanlogin)) then
    raise exception 'studio_owner must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS';
  end if;
  select count(*) into users_all from auth.users;
  select count(*) into sessions_all from auth.sessions;
  perform set_config('role', 'studio_owner', true);
  select count(*) into users_owner from auth.users;
  select count(*) into sessions_owner from auth.sessions;
  perform auth.uid(); perform auth.jwt();
  perform 1 from app_private.settings;
  perform set_config('role', 'none', true);
  if users_owner <> users_all or sessions_owner <> sessions_all then
    raise exception 'studio_owner sees %/% users and %/% sessions; aborting to keep logins working',
      users_owner, users_all, sessions_owner, sessions_all;
  end if;
end $$;

commit;
