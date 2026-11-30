-- Second Studio administrator: brenno.mancini@gmail.com.
-- Same rules as bentomancini@gmail.com: the Auth e-mail is checked by
-- is_admin() on every admin action, and new accounts with this e-mail start as
-- admin. Keep in sync with src/lib/server/admins.ts.
-- No password or account is created here: the account comes from the normal
-- sign-up (with e-mail confirmation). If it already exists, it is promoted.
begin;

create or replace function app_private.is_admin(p_user uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from app_private.user_roles ur
    join auth.users u on u.id = ur.user_id
    where ur.user_id = p_user and ur.role = 'admin'
      and (lower(u.email) in ('bentomancini@gmail.com', 'brenno.mancini@gmail.com') or u.email like '%@example.invalid')
  )
$$;

create or replace function app_private.on_auth_user_created() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(new.email);
  v_role text := case when v_email in ('bentomancini@gmail.com', 'brenno.mancini@gmail.com') then 'admin' else 'student' end;
begin
  insert into app_private.profiles(id, full_name)
  values (new.id, coalesce(nullif(left(trim(new.raw_user_meta_data->>'full_name'),120),''),
    case v_email when 'bentomancini@gmail.com' then 'Bento Mancini' when 'brenno.mancini@gmail.com' then 'Brenno Mancini' else 'Aluno' end))
  on conflict (id) do nothing;
  insert into app_private.user_roles(user_id, role) values (new.id, v_role)
  on conflict (user_id) do update set role = v_role;
  return new;
end $$;

-- Promote the account if it was created before this migration.
update app_private.user_roles ur set role = 'admin'
from auth.users u
where u.id = ur.user_id and lower(u.email) = 'brenno.mancini@gmail.com' and ur.role <> 'admin';

revoke all on function app_private.is_admin(uuid), app_private.on_auth_user_created() from public, anon, authenticated, service_role;
commit;
