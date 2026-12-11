-- Student notifications by e-mail and Web Push (2026-12-10).
--
-- * notification_outbox: one row per (kind, reservation). Written in the SAME
--   transaction as the business change; a Node dispatcher (service_role) claims,
--   sends and acknowledges rows. Nothing here talks to a provider.
--   - session_cancelled: enqueued by a trigger when a confirmed reservation is
--     cancelled because its class was cancelled (admin.sessions.archive or
--     admin.sessions.update status=cancelled; both run the same cascade).
--   - class_reminder: enqueued by the dispatcher 'claim' for classes starting
--     within 2 hours, only if the reservation existed 2h15 before the start.
-- * push_subscriptions: Web Push endpoints per user (max 10, oldest evicted).
-- * profiles.email_reminders: opt-out of reminder e-mails (cancellation notices
--   are transactional and always sent).
-- * Every 5 minutes, pg_cron + pg_net call POST /api/cron/notifications, reading
--   the URL and the bearer secret from Supabase Vault at run time. Scheduled only
--   when the extensions and both Vault secrets exist; otherwise NOTICE.
--
-- Safe to re-run. Owner/grants follow 202612100001.
begin;

alter table app_private.profiles add column if not exists email_reminders boolean not null default true;

create table if not exists app_private.notification_outbox (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('session_cancelled','class_reminder')),
  student_id uuid not null references app_private.students(id),
  -- null for students without an account (pre-registered by the admin): e-mail only.
  user_id uuid references app_private.profiles(id),
  session_id uuid not null references app_private.class_sessions(id),
  reservation_id uuid not null references app_private.reservations(id),
  payload jsonb not null default '{}',
  created_at timestamptz not null default now(),
  -- pending -> sent | skipped (no address/opt-out/no device/unconfigured) | failed (gave up).
  email_state text not null default 'pending' check (email_state in ('pending','sent','skipped','failed')),
  push_state text not null default 'pending' check (push_state in ('pending','sent','skipped','failed')),
  email_sent_at timestamptz,
  push_sent_at timestamptz,
  done_at timestamptz,
  locked_until timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  last_error text check (length(last_error) <= 300),
  unique (kind, reservation_id)
);
create index if not exists notification_outbox_pending_idx on app_private.notification_outbox(created_at, id) where done_at is null;
create index if not exists notification_outbox_created_idx on app_private.notification_outbox(created_at);

create table if not exists app_private.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_private.profiles(id),
  endpoint text not null unique check (length(endpoint) between 20 and 1000),
  p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}={0,2}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{16,32}={0,2}$'),
  user_agent text check (length(user_agent) <= 300),
  created_at timestamptz not null default now(),
  last_success_at timestamptz,
  failed_at timestamptz
);
create index if not exists push_subscriptions_user_idx on app_private.push_subscriptions(user_id);

alter table app_private.notification_outbox enable row level security;
alter table app_private.push_subscriptions enable row level security;
revoke all on app_private.notification_outbox, app_private.push_subscriptions from public, anon, authenticated, service_role;

-- Only browser push services may receive server-side requests (no SSRF to
-- arbitrary hosts): Chrome/Android (FCM), Firefox, Edge/Windows (WNS), Safari/iOS.
create or replace function app_private.push_endpoint_allowed(p_endpoint text) returns boolean
language sql immutable set search_path = '' as $$
  select p_endpoint is not null and length(p_endpoint) between 20 and 1000
    and p_endpoint ~ '^https://([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com|push\.apple\.com)/[^[:space:]]*$'
$$;

-- Cancellation notice, same transaction as the cascade in studio_command.
-- charge: 'credit' (a class credit was used and is returned because the
-- reservation is no longer confirmed, see app_private.credits_left), 'period'
-- (unlimited plan, nothing was deducted) or 'none'.
create or replace function app_private.enqueue_session_cancelled() returns trigger
language plpgsql set search_path = '' as $$
declare s app_private.class_sessions; account uuid; charge text;
begin
  select * into s from app_private.class_sessions where id=new.session_id;
  if s.status <> 'cancelled' then return new; end if;
  select user_id into account from app_private.students where id=new.student_id;
  charge := case
    when exists(select 1 from app_private.credit_uses where reservation_id=new.id) then 'credit'
    when app_private.period_allows(new.student_id,s.starts_at,s.timezone,true) then 'period'
    else 'none' end;
  insert into app_private.notification_outbox(kind,student_id,user_id,session_id,reservation_id,payload)
  values('session_cancelled',new.student_id,account,s.id,new.id,jsonb_build_object('charge',charge))
  on conflict (kind,reservation_id) do nothing;
  return new;
end $$;
drop trigger if exists studio_enqueue_session_cancelled on app_private.reservations;
create trigger studio_enqueue_session_cancelled after update of status on app_private.reservations
for each row when (old.status='confirmed' and new.status='cancelled')
execute function app_private.enqueue_session_cancelled();

-- Authenticated user: preferences and push devices.
create or replace function public.studio_notifications_me(p_action text, p_body jsonb default '{}', p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); k jsonb;
begin
  if p_action <> 'read' then perform app_private.require_expected_actor(p_expected_actor,u); end if;
  if p_action='update' then
    perform app_private.keys(p_body,array['emailReminders'],array['emailReminders']);
    if jsonb_typeof(p_body->'emailReminders') <> 'boolean' then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- Not part of the profile form: does not bump profiles.version.
    update app_private.profiles set email_reminders=(p_body->>'emailReminders')::boolean,updated_at=now() where id=u;
    perform app_private.audit(u,'notifications.update',u,jsonb_build_object('emailReminders',p_body->'emailReminders'));
  elsif p_action='push.subscribe' then
    perform app_private.keys(p_body,array['endpoint','keys','userAgent'],array['endpoint','keys']);
    k := p_body->'keys';
    if jsonb_typeof(p_body->'endpoint') <> 'string' or not app_private.push_endpoint_allowed(p_body->>'endpoint')
      or jsonb_typeof(k) <> 'object' or exists(select 1 from jsonb_object_keys(k) j(key) where j.key not in ('p256dh','auth'))
      or jsonb_typeof(k->'p256dh') is distinct from 'string' or jsonb_typeof(k->'auth') is distinct from 'string'
      or (p_body ? 'userAgent' and jsonb_typeof(p_body->'userAgent') not in ('string','null')) then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    perform pg_advisory_xact_lock(hashtextextended('push:'||u::text,0));
    -- A browser endpoint belongs to whoever is signed in on that device now.
    insert into app_private.push_subscriptions(user_id,endpoint,p256dh,auth,user_agent)
    values(u,p_body->>'endpoint',k->>'p256dh',k->>'auth',left(p_body->>'userAgent',300))
    on conflict (endpoint) do update set user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,
      user_agent=excluded.user_agent,created_at=now(),failed_at=null;
    delete from app_private.push_subscriptions where user_id=u and id not in (
      select id from app_private.push_subscriptions where user_id=u
      order by greatest(created_at,coalesce(last_success_at,created_at)) desc, id limit 10);
    perform app_private.audit(u,'notifications.push.subscribe',u);
  elsif p_action='push.unsubscribe' then
    perform app_private.keys(p_body,array['endpoint'],array['endpoint']);
    if jsonb_typeof(p_body->'endpoint') <> 'string' then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    delete from app_private.push_subscriptions where user_id=u and endpoint=p_body->>'endpoint';
    perform app_private.audit(u,'notifications.push.unsubscribe',u);
  elsif p_action <> 'read' then
    raise exception using errcode='PT422',message='INVALID_INPUT';
  end if;
  return jsonb_build_object(
    'emailReminders',(select email_reminders from app_private.profiles where id=u),
    'pushSubscriptions',(select count(*)::integer from app_private.push_subscriptions where user_id=u));
end $$;

-- Dispatcher (service_role only): claim and ack.
create or replace function public.studio_notifications_dispatch(p_action text, p_body jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lim integer; ids uuid[]; result jsonb; n integer;
begin
  if p_action='claim' then
    perform app_private.keys(p_body,array['limit']);
    lim := coalesce((p_body->>'limit')::integer,10);
    if lim not between 1 and 50 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- 1. Due reminders (idempotent through unique(kind,reservation_id)).
    insert into app_private.notification_outbox(kind,student_id,user_id,session_id,reservation_id)
    select 'class_reminder',r.student_id,st.user_id,s.id,r.id
    from app_private.class_sessions s
    join app_private.reservations r on r.session_id=s.id and r.status='confirmed'
    join app_private.students st on st.id=r.student_id and st.archived_at is null
    where s.status='published' and s.starts_at > now() and s.starts_at <= now()+interval '2 hours'
      and r.created_at <= s.starts_at-interval '2 hours 15 minutes'
    on conflict (kind,reservation_id) do nothing;
    -- 2. Reminders that no longer make sense are closed without sending.
    update app_private.notification_outbox o set done_at=now(),locked_until=null,last_error='stale',
      email_state=case when o.email_state='pending' then 'skipped' else o.email_state end,
      push_state=case when o.push_state='pending' then 'skipped' else o.push_state end
    from app_private.reservations r, app_private.class_sessions s
    where o.kind='class_reminder' and o.done_at is null and r.id=o.reservation_id and s.id=o.session_id
      and (r.status<>'confirmed' or s.status<>'published' or s.starts_at<=now());
    -- 3. Give up after 5 attempts or 24 hours.
    update app_private.notification_outbox o set done_at=now(),locked_until=null,
      email_state=case when o.email_state='pending' then 'failed' else o.email_state end,
      push_state=case when o.push_state='pending' then 'failed' else o.push_state end
    where o.done_at is null and (o.attempts>=5 or o.created_at<=now()-interval '24 hours')
      and (o.locked_until is null or o.locked_until<now());
    -- 4. Claim. The lease keeps concurrent dispatchers from sending twice after this commit.
    with picked as (
      select id from app_private.notification_outbox
      where done_at is null and attempts<5 and created_at>now()-interval '24 hours'
        and (locked_until is null or locked_until<now())
      order by created_at,id limit lim for update skip locked
    ), claimed as (
      update app_private.notification_outbox o set attempts=o.attempts+1,locked_until=now()+interval '2 minutes'
      from picked where o.id=picked.id returning o.id
    ) select coalesce(array_agg(id),'{}') into ids from claimed;
    -- 5. Everything the sender needs; e-mail is null when it must not be sent.
    select coalesce(jsonb_agg(item order by created_at,id),'[]') into result from (
      select o.created_at,o.id,jsonb_build_object(
        'id',o.id,'kind',o.kind,'attempt',o.attempts,
        'emailPending',o.email_state='pending','pushPending',o.push_state='pending',
        'recipient',jsonb_build_object('name',st.full_name,
          'email',case when o.email_state<>'pending' then null
            when o.kind='class_reminder' and not coalesce(p.email_reminders,true) then null
            else coalesce(au.email,st.contact_email) end,
          'emailOptOut',o.kind='class_reminder' and not coalesce(p.email_reminders,true)),
        'session',jsonb_build_object('id',s.id,'title',s.title,'startsAt',s.starts_at,'timezone',s.timezone,
          'cancelUntil',(select case when cfg.policies->'cancellation'->>'mode'='restricted'
            then s.starts_at-make_interval(mins=>(cfg.policies->'cancellation'->>'minNoticeMinutes')::integer) end
            from app_private.settings cfg where cfg.singleton)),
        'bikeLabel',b.label,
        'charge',o.payload->>'charge',
        'push',case when o.push_state='pending' and o.user_id is not null then
          (select coalesce(jsonb_agg(jsonb_build_object('endpoint',ps.endpoint,'p256dh',ps.p256dh,'auth',ps.auth) order by ps.created_at,ps.id),'[]')
           from app_private.push_subscriptions ps where ps.user_id=o.user_id) else '[]'::jsonb end) item
      from app_private.notification_outbox o
      join app_private.students st on st.id=o.student_id
      join app_private.class_sessions s on s.id=o.session_id
      join app_private.reservations r on r.id=o.reservation_id
      left join app_private.bikes b on b.id=r.bike_id
      left join app_private.profiles p on p.id=o.user_id
      left join auth.users au on au.id=o.user_id
      where o.id=any(ids)
    ) q;
    return jsonb_build_object('items',result);
  elsif p_action='ack' then
    perform app_private.keys(p_body,array['items'],array['items']);
    if jsonb_typeof(p_body->'items') <> 'array' or jsonb_array_length(p_body->'items') > 100
      or exists(select 1 from jsonb_array_elements(p_body->'items') e where jsonb_typeof(e) <> 'object'
        or exists(select 1 from jsonb_object_keys(e) j(key) where j.key not in ('id','email','push','error','okEndpoints','goneEndpoints'))
        or coalesce(e->>'email','') not in ('','sent','skipped','failed') or coalesce(e->>'push','') not in ('','sent','skipped','failed')
        or (e ? 'okEndpoints' and jsonb_typeof(e->'okEndpoints') <> 'array')
        or (e ? 'goneEndpoints' and jsonb_typeof(e->'goneEndpoints') <> 'array')) then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- 'failed' keeps the channel pending for the next attempt; sent/skipped are final.
    with v as (
      select (e->>'id')::uuid id, nullif(e->>'email','') email, nullif(e->>'push','') push, left(nullif(e->>'error',''),300) err
      from jsonb_array_elements(p_body->'items') e
    ), upd as (
      update app_private.notification_outbox o set
        email_state=case when o.email_state='pending' and v.email in ('sent','skipped') then v.email else o.email_state end,
        email_sent_at=case when o.email_state='pending' and v.email='sent' then now() else o.email_sent_at end,
        push_state=case when o.push_state='pending' and v.push in ('sent','skipped') then v.push else o.push_state end,
        push_sent_at=case when o.push_state='pending' and v.push='sent' then now() else o.push_sent_at end,
        last_error=v.err, locked_until=null,
        done_at=case when (o.email_state<>'pending' or v.email in ('sent','skipped'))
          and (o.push_state<>'pending' or v.push in ('sent','skipped')) then coalesce(o.done_at,now()) else o.done_at end
      from v where o.id=v.id returning o.id
    ) select count(*) into n from upd;
    -- Push services answer 404/410 for expired devices: forget them. Only the item owner's endpoints.
    delete from app_private.push_subscriptions ps using app_private.notification_outbox o, jsonb_array_elements(p_body->'items') e
      where o.id=(e->>'id')::uuid and ps.user_id=o.user_id
        and ps.endpoint in (select jsonb_array_elements_text(coalesce(e->'goneEndpoints','[]')));
    update app_private.push_subscriptions ps set last_success_at=now(),failed_at=null
      from app_private.notification_outbox o, jsonb_array_elements(p_body->'items') e
      where o.id=(e->>'id')::uuid and ps.user_id=o.user_id
        and ps.endpoint in (select jsonb_array_elements_text(coalesce(e->'okEndpoints','[]')));
    return jsonb_build_object('acked',n);
  end if;
  raise exception using errcode='PT422',message='INVALID_INPUT';
end $$;

-- Retention (202612100001) + notification outbox older than 30 days.
create or replace function app_private.housekeeping() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n_rate integer; n_recovery integer; n_idem integer; n_guards integer; n_outbox integer;
begin
  delete from app_private.rate_limits where window_at < now()-interval '1 day';
  get diagnostics n_rate = row_count;
  delete from app_private.recovery_grants where expires_at < now()-interval '1 day';
  get diagnostics n_recovery = row_count;
  delete from app_private.idempotency_operations where created_at < now()-interval '90 days';
  get diagnostics n_idem = row_count;
  delete from app_private.session_guards g where g.created_at < now()-interval '60 days'
    and not exists(select 1 from auth.sessions a where a.id=g.session_id)
    and not exists(select 1 from app_private.recovery_grants rg where rg.session_id=g.session_id);
  get diagnostics n_guards = row_count;
  -- Nothing references the outbox; after 30 days it has no operational use.
  delete from app_private.notification_outbox where created_at < now()-interval '30 days';
  get diagnostics n_outbox = row_count;
  return jsonb_build_object('rateLimits',n_rate,'recoveryGrants',n_recovery,'idempotencyOperations',n_idem,'sessionGuards',n_guards,'notificationOutbox',n_outbox);
end $$;

-- (Re)schedules the 5-minute dispatcher call. Run again after creating or
-- changing the Vault secrets: select app_private.schedule_notifications();
-- The job text holds no secret: it reads both values from Vault on every run.
create or replace function app_private.schedule_notifications() returns text
language plpgsql set search_path = '' as $$
declare found_secrets integer;
begin
  if (select count(*) from pg_available_extensions where name in ('pg_cron','pg_net')) < 2 then
    return 'skipped: pg_cron/pg_net not available';
  end if;
  if to_regclass('vault.decrypted_secrets') is null then return 'skipped: Supabase Vault not available'; end if;
  execute $q$select count(*) from vault.decrypted_secrets where name in ('studio_notify_url','studio_notify_secret')$q$ into found_secrets;
  if found_secrets < 2 then return 'skipped: Vault secrets studio_notify_url/studio_notify_secret missing'; end if;
  execute 'create extension if not exists pg_cron with schema pg_catalog';
  execute 'create extension if not exists pg_net with schema extensions';
  execute $q$select cron.unschedule(jobid) from cron.job where jobname = 'studio-notifications'$q$;
  execute $q$select cron.schedule('studio-notifications', '*/5 * * * *', $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'studio_notify_url'),
      headers := jsonb_build_object('Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'studio_notify_secret')),
      body := '{}'::jsonb,
      timeout_milliseconds := 20000)
  $job$)$q$;
  return 'scheduled: studio-notifications every 5 minutes';
end $$;

revoke all on function app_private.push_endpoint_allowed(text), app_private.enqueue_session_cancelled(),
  app_private.housekeeping(), app_private.schedule_notifications() from public, anon, authenticated, service_role;
revoke all on function public.studio_notifications_me(text,jsonb,uuid), public.studio_notifications_dispatch(text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.studio_notifications_me(text,jsonb,uuid) to authenticated;
grant execute on function public.studio_notifications_dispatch(text,jsonb) to service_role;

-- Same owner handover as 202612100001: new objects follow the existing Studio code.
do $owner$
declare r record;
begin
  if exists (select 1 from pg_proc p where p.oid = 'app_private.booking_reason(uuid,uuid,boolean)'::regprocedure
      and pg_get_userbyid(p.proowner) = 'studio_owner') then
    grant create on schema app_private, public to studio_owner;
    for r in select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app_private' and c.relkind = 'r' and pg_get_userbyid(c.relowner) <> 'studio_owner'
    loop
      execute format('alter table app_private.%I owner to studio_owner', r.relname);
    end loop;
    for r in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where pg_get_userbyid(p.proowner) <> 'studio_owner' and p.prokind = 'f'
        and (n.nspname = 'app_private' or (n.nspname = 'public' and p.proname like 'studio\_%'))
    loop
      execute format('alter function %s owner to studio_owner', r.sig);
    end loop;
    revoke create on schema app_private, public from studio_owner;
    -- Jobs and operators run as the migrating role, which no longer owns these.
    execute format('grant execute on function app_private.housekeeping(), app_private.schedule_notifications() to %I', current_user);
  end if;
end $owner$;

-- Schedule only where everything exists; never fail the migration for it.
do $cron$
declare outcome text;
begin
  begin
    outcome := app_private.schedule_notifications();
  exception when others then
    outcome := 'skipped: ' || sqlerrm;
  end;
  raise notice 'studio notifications schedule: %', outcome;
end $cron$;

commit;
