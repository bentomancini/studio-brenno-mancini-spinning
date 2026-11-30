-- Least privilege for the Studio's SECURITY DEFINER code (security review 2026-11-07, SEC-01).
--
-- Moves every private object and Studio RPC from the migrating role to
-- studio_owner: a NOLOGIN role with no superuser, no BYPASSRLS and read-only
-- access to the few Auth columns the session guards need.
--
-- Applicability: studio_owner must be able to read auth.users/auth.sessions.
-- When those tables enforce RLS and belong to another role (managed Supabase:
-- supabase_auth_admin, checked 2026-11-30 on PostgreSQL 17.11), only that role
-- could add the read policy. In that case this migration changes NOTHING and
-- reports a NOTICE: the definer code stays owned by postgres, which on managed
-- Supabase is not a superuser (the review's main concern). Accepted risk,
-- documented in docs/SECURITY-REVIEW-2026-11-07.md.
--
-- Safety: one transaction. Before committing, it impersonates studio_owner and
-- proves it sees every Auth user and session row; any failure rolls back all.
-- Idempotent: re-run after migrations that create private objects.
begin;

do $migration$
declare
  r record; col text; can_policy boolean;
  users_all bigint; sessions_all bigint; users_owner bigint; sessions_owner bigint; bad text;
begin
  -- 0. Feasibility: Auth RLS needs a studio_owner policy, which only the table owner can create.
  select bool_and(not c.relrowsecurity or pg_has_role(current_user, c.relowner, 'USAGE')
      or exists (select 1 from pg_policies p where p.schemaname = 'auth' and p.tablename = c.relname and p.policyname = 'studio_owner_read'))
    into can_policy
  from pg_class c where c.oid in ('auth.users'::regclass, 'auth.sessions'::regclass);
  if not can_policy then
    raise notice 'restrict_function_owner skipped: auth.users/auth.sessions enforce RLS and belong to another role; only that role can grant studio_owner a read policy. Nothing was changed.';
    return;
  end if;

  -- 1. Role: created only when missing; an existing role is never ALTERed
  --    (changing role attributes needs a superuser on managed platforms).
  if not exists (select 1 from pg_roles where rolname = 'studio_owner') then
    create role studio_owner nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit;
  elsif exists (select 1 from pg_roles where rolname = 'studio_owner'
    and (rolsuper or rolbypassrls or rolcanlogin or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'studio_owner already exists with excess privileges. Fix it as a superuser first; nothing was applied.';
  end if;

  -- 2. The migrating role must be able to SET ROLE studio_owner (ALTER OWNER and
  --    the self-check). PostgreSQL 16+ gives a role's creator only ADMIN on it.
  if current_setting('server_version_num')::integer >= 160000 then
    if not pg_has_role(current_user, 'studio_owner', 'SET') then
      execute format('grant studio_owner to %I with set true, inherit false', current_user);
    end if;
  elsif not pg_has_role(current_user, 'studio_owner', 'member') then
    execute format('grant studio_owner to %I', current_user);
  end if;

  -- 3. Schemas. CREATE is needed by ALTER OWNER only; revoked again below.
  grant usage on schema app_private, public to studio_owner;
  grant create on schema app_private, public to studio_owner;

  -- 4. Auth: read-only access to the columns used by the guards, granted only when missing.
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
  for r in select c.relname from pg_class c where c.oid in ('auth.users'::regclass, 'auth.sessions'::regclass) and c.relrowsecurity
    and not exists (select 1 from pg_policies p where p.schemaname = 'auth' and p.tablename = c.relname and p.policyname = 'studio_owner_read')
  loop
    execute format('create policy studio_owner_read on auth.%I for select to studio_owner using (true)', r.relname);
  end loop;

  -- 5. Hand over private tables, sequences, views and functions, and the public
  --    Studio RPCs. Existing grants (e.g. EXECUTE to authenticated) are kept.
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
  revoke create on schema app_private, public from studio_owner;

  -- 6. Self-check. Any failure rolls the whole transaction back.
  select string_agg(rolname, ', ') into bad from pg_roles
  where rolname in ('anon','authenticated','service_role') and pg_has_role(rolname, 'studio_owner', 'member');
  if bad is not null then raise exception 'API roles must not be members of studio_owner: %', bad; end if;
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
end $migration$;

commit;
