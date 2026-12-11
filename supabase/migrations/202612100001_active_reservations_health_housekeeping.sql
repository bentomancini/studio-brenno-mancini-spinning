-- Fixes and operations (2026-12-10).
--
-- 1. "Active" reservations are confirmed reservations of published classes
--    that have NOT ended yet (ends_at > now()). The RESERVATION_LIMIT rule and
--    the reservations list (history=false/true) used to count past classes
--    that were still 'published', blocking students for good.
-- 2. The cancellation notice window applies only to students: an
--    administrator may cancel a reservation at any time. Every other check
--    (reservation exists, class published, adminOnBehalf) stays.
-- 3. DTOs: session.cancelUntil (starts_at - minNoticeMinutes when the
--    cancellation policy is restricted, else null) and reservation.bikeLabel.
-- 4. public.studio_health(): trivial RPC for GET /api/health (anon).
-- 5. app_private.housekeeping(): retention for operational tables (never
--    audit_events). Scheduled daily with pg_cron only when available.
--
-- Safe to re-run. Works whether the Studio functions belong to the migrating
-- role (managed Supabase) or to studio_owner (202611300001 applied).
begin;

-- 1 + 2. Same signature and checks as 202611290001, except the two rules above.
create or replace function app_private.booking_reason(p_session uuid,p_student uuid,p_cancel boolean default false) returns text
language plpgsql stable set search_path = '' as $$
declare c app_private.class_sessions; p jsonb; n integer; begin
  select * into c from app_private.class_sessions where id=p_session;
  if not found then return 'NOT_FOUND'; end if;
  if not app_private.policies_ready() then return 'POLICY_UNCONFIGURED'; end if;
  if c.status <> 'published' then return 'SESSION_NOT_BOOKABLE'; end if;
  select policies into p from app_private.settings where singleton;
  if p_cancel then
    -- The notice window protects the Studio from late student cancellations;
    -- administrators (who also pass adminOnBehalf in booking_command) are exempt.
    if p->'cancellation'->>'mode'='restricted'
      and c.starts_at < now()+make_interval(mins=>(p->'cancellation'->>'minNoticeMinutes')::integer)
      and not app_private.is_admin(auth.uid())
    then return 'CANCELLATION_WINDOW'; end if;
  else
    if not exists(select 1 from app_private.students where id=p_student and archived_at is null) then return 'STUDENT_INACTIVE'; end if;
    if exists(select 1 from app_private.reservations where session_id=p_session and student_id=p_student and status='confirmed') then return 'ALREADY_RESERVED'; end if;
    select count(*) into n from app_private.reservations where session_id=p_session and status='confirmed';
    if n >= c.capacity then return 'SESSION_FULL'; end if;
    if p->'bookingWindow'->>'mode'='restricted' then
      if c.starts_at < now()+make_interval(mins=>(p->'bookingWindow'->>'minNoticeMinutes')::integer)
        or c.starts_at > now()+make_interval(mins=>(p->'bookingWindow'->>'maxAdvanceMinutes')::integer)
      then return 'BOOKING_WINDOW'; end if;
    end if;
    -- Only classes that have not ended yet are active reservations.
    if p->'eligibility'->>'mode'='restricted' and
      (select count(*) from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
        where r.student_id=p_student and r.status='confirmed' and s.status='published' and s.ends_at > now()) >= (p->'eligibility'->>'maxActiveReservations')::integer
    then return 'RESERVATION_LIMIT'; end if;
    if (select require_plan from app_private.billing_settings where singleton)
      and not app_private.is_admin(auth.uid())
      and not app_private.period_allows(p_student,c.starts_at,c.timezone)
      and app_private.credit_payment(p_student,c.starts_at) is null
    then return case when app_private.period_allows(p_student,c.starts_at,c.timezone,true) then 'PLAN_PREVIOUS_DAY' else 'PLAN_REQUIRED' end; end if;
  end if;
  return null;
end $$;

-- 3. Reservation DTO (202610300002) + bikeLabel.
create or replace function app_private.reservation_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id',r.id,'sessionId',r.session_id,'studentId',r.student_id,
    'bikeId',r.bike_id,'bikeLabel',b.label,'status',r.status,'createdAt',r.created_at,'cancelledAt',r.cancelled_at,
    'version',r.version,'attendance',coalesce(a.status,'unmarked'))
  from app_private.reservations r left join app_private.attendance a on a.reservation_id=r.id
  left join app_private.bikes b on b.id=r.bike_id where r.id=p_id
$$;

-- 3. Session DTO (202610300002) + cancelUntil.
create or replace function app_private.session_dto(p_id uuid,p_actor uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'id',s.id,'title',s.title,'instructor',jsonb_build_object('id',i.id,'name',i.name),
    'startsAt',s.starts_at,'endsAt',s.ends_at,'timezone',s.timezone,
    'durationMinutes',extract(epoch from (s.ends_at-s.starts_at))/60,
    'sessionStatus',s.status,'capacity',s.capacity,
    'availability',s.capacity-(select count(*) from app_private.reservations where session_id=s.id and status='confirmed'),
    'bikeMode',s.bike_mode,'version',s.version,
    'cancelUntil',(select case when st2.policies->'cancellation'->>'mode'='restricted'
      then s.starts_at-make_interval(mins=>(st2.policies->'cancellation'->>'minNoticeMinutes')::integer) end
      from app_private.settings st2 where st2.singleton),
    'myReservation',(select app_private.reservation_dto(r.id) from app_private.reservations r
      join app_private.students st on st.id=r.student_id where r.session_id=s.id and st.user_id=p_actor
      order by (r.status='confirmed') desc,r.created_at desc,r.id limit 1),
    'allowedActions',jsonb_build_object('reserve',reason.code is null,'reasonCode',reason.code),
    'asOf',statement_timestamp())
  from app_private.class_sessions s join app_private.instructors i on i.id=s.instructor_id
  left join app_private.students st on st.user_id=p_actor
  cross join lateral (select app_private.booking_reason(s.id,st.id) code) reason
  where s.id=p_id
$$;

-- 1. studio_read (202610300002), only the history filter changes:
--    history=false: confirmed reservations of published classes not ended yet;
--    history=true : cancelled reservations, cancelled/completed classes, or classes already ended.
create or replace function public.studio_read(p_resource text,p_id uuid default null,p_query jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); adm boolean := app_private.is_admin(u); st uuid;
  lim integer := coalesce((p_query->>'limit')::integer,30); offst integer := coalesce((p_query->>'offset')::integer,0);
  result jsonb; op app_private.idempotency_operations;
begin
  if lim not between 1 and 100 or offst not between 0 and 100000 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  select id into st from app_private.students where user_id=u;
  if p_resource like 'admin.%' and not adm then raise exception using errcode='PT403',message='FORBIDDEN'; end if;
  if p_resource='me' then
    select jsonb_build_object('id',id,'fullName',full_name,'phone',phone,'version',version,'studentId',st,
      'role',(select role from app_private.user_roles where user_id=u)) into result from app_private.profiles where id=u;
  elsif p_resource='operations' then
    select * into op from app_private.idempotency_operations where actor_id=u and key=p_query->>'key' and outcome is not null;
    if not found then return jsonb_build_object('state','not_observed'); end if;
    return jsonb_build_object('state','observed','operation',op.result,'currentResource',app_private.reservation_dto(op.resource_id));
  elsif p_resource in ('sessions','admin.sessions') then
    if p_id is not null then
      select app_private.session_dto(id,u) into result from app_private.class_sessions where id=p_id and (adm or status <> 'draft');
    else
      select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select app_private.session_dto(id,u) dto from app_private.class_sessions
        where (adm or status <> 'draft') and (p_query->>'from' is null or starts_at >= (p_query->>'from')::timestamptz)
        and (p_query->>'to' is null or starts_at < (p_query->>'to')::timestamptz)
        order by starts_at,id limit lim offset offst
      ) q;
    end if;
  elsif p_resource='session_bikes' then
    if not exists(select 1 from app_private.class_sessions where id=p_id and (adm or status<>'draft')) then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('id',b.id,'label',b.label,'available',not exists(
      select 1 from app_private.reservations r where r.session_id=p_id and r.bike_id=b.id and r.status='confirmed')) order by b.label,b.id),'[]'),
      'asOf',statement_timestamp()) into result from app_private.session_bikes sb join app_private.bikes b on b.id=sb.bike_id where sb.session_id=p_id;
  elsif p_resource in ('reservations','admin.reservations') then
    if p_id is not null then
      select app_private.reservation_dto(id) into result from app_private.reservations where id=p_id and (p_resource='admin.reservations' or student_id=st);
    else
      select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select app_private.reservation_dto(r.id) || jsonb_build_object('session',app_private.session_dto(s.id,u)) dto
        from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
        where (p_resource='admin.reservations' or r.student_id=st)
          and (p_query->>'sessionId' is null or r.session_id=(p_query->>'sessionId')::uuid)
          and (p_query->>'studentId' is null or (p_resource='admin.reservations' and r.student_id=(p_query->>'studentId')::uuid))
          and (p_query->>'history' is null or case when (p_query->>'history')::boolean
            then r.status='cancelled' or s.status in ('cancelled','completed') or s.ends_at <= now()
            else r.status='confirmed' and s.status='published' and s.ends_at > now() end)
        order by r.created_at desc,r.id limit lim offset offst
      ) q;
    end if;
  elsif p_resource='admin.students' then
    if p_id is not null then
      select jsonb_build_object('id',id,'userId',user_id,'fullName',full_name,'contactEmail',contact_email,'phone',phone,
        'archivedAt',archived_at,'invited',invited_user_id is not null,'version',version) into result from app_private.students where id=p_id;
    else
      select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select jsonb_build_object('id',id,'userId',user_id,'fullName',full_name,'contactEmail',contact_email,'phone',phone,
          'archivedAt',archived_at,'invited',invited_user_id is not null,'version',version) dto
        from app_private.students order by full_name,id limit lim offset offst
      ) q;
    end if;
  elsif p_resource in ('admin.instructors','admin.bikes') then
    if p_resource='admin.instructors' then
      if p_id is not null then select jsonb_build_object('id',id,'name',name,'bio',bio,'archivedAt',archived_at,'version',version) into result from app_private.instructors where id=p_id;
      else select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select jsonb_build_object('id',id,'name',name,'bio',bio,'archivedAt',archived_at,'version',version) dto from app_private.instructors order by name,id limit lim offset offst) q;
      end if;
    else
      if p_id is not null then select jsonb_build_object('id',id,'label',label,'archivedAt',archived_at,'version',version) into result from app_private.bikes where id=p_id;
      else select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select jsonb_build_object('id',id,'label',label,'archivedAt',archived_at,'version',version) dto from app_private.bikes order by label,id limit lim offset offst) q;
      end if;
    end if;
  elsif p_resource='admin.settings' then
    select jsonb_build_object('policies',policies,'version',version) into result from app_private.settings where singleton;
  else raise exception using errcode='PT404',message='NOT_FOUND';
  end if;
  if result is null then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
  return result;
end $$;

-- 4. Health check: no table access, no data, callable without a user session.
create or replace function public.studio_health() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('ok',true,'at',now())
$$;

-- 5. Retention. audit_events and business data are never deleted.
--    Order matters: recovery_grants reference session_guards.
create or replace function app_private.housekeeping() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n_rate integer; n_recovery integer; n_idem integer; n_guards integer;
begin
  -- Longest rate-limit window is 86400 s: older rows would reset anyway.
  delete from app_private.rate_limits where window_at < now()-interval '1 day';
  get diagnostics n_rate = row_count;
  delete from app_private.recovery_grants where expires_at < now()-interval '1 day';
  get diagnostics n_recovery = row_count;
  -- Nothing references idempotency_operations; after 90 days a client can no
  -- longer replay or observe that key (it is reported as not_observed).
  delete from app_private.idempotency_operations where created_at < now()-interval '90 days';
  get diagnostics n_idem = row_count;
  -- A guard whose Auth session is gone can never authenticate or be re-registered.
  delete from app_private.session_guards g where g.created_at < now()-interval '60 days'
    and not exists(select 1 from auth.sessions a where a.id=g.session_id)
    and not exists(select 1 from app_private.recovery_grants rg where rg.session_id=g.session_id);
  get diagnostics n_guards = row_count;
  return jsonb_build_object('rateLimits',n_rate,'recoveryGrants',n_recovery,'idempotencyOperations',n_idem,'sessionGuards',n_guards);
end $$;

revoke all on function app_private.booking_reason(uuid,uuid,boolean), app_private.reservation_dto(uuid),
  app_private.session_dto(uuid,uuid), app_private.housekeeping() from public, anon, authenticated, service_role;
revoke all on function public.studio_read(text,uuid,jsonb), public.studio_health() from public, anon, authenticated, service_role;
grant execute on function public.studio_read(text,uuid,jsonb) to authenticated;
grant execute on function public.studio_health() to anon, authenticated;

-- New functions follow the owner of the existing Studio code: studio_owner when
-- 202611300001 handed it over, otherwise they stay with the migrating role.
do $owner$
declare r record;
begin
  if exists (select 1 from pg_proc p where p.oid = 'app_private.booking_reason(uuid,uuid,boolean)'::regprocedure
      and pg_get_userbyid(p.proowner) = 'studio_owner') then
    grant create on schema app_private, public to studio_owner;
    for r in select p.oid::regprocedure sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where pg_get_userbyid(p.proowner) <> 'studio_owner' and p.prokind = 'f'
        and (n.nspname = 'app_private' or (n.nspname = 'public' and p.proname like 'studio\_%'))
    loop
      execute format('alter function %s owner to studio_owner', r.sig);
    end loop;
    revoke create on schema app_private, public from studio_owner;
    -- pg_cron runs jobs as the scheduling role, which no longer owns housekeeping().
    execute format('grant execute on function app_private.housekeeping() to %I', current_user);
  end if;
end $owner$;

-- 5. Daily schedule, only where pg_cron exists (Supabase); absent in local tests.
do $cron$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_cron not available: app_private.housekeeping() is not scheduled.';
    return;
  end if;
  begin
    execute 'create extension if not exists pg_cron with schema pg_catalog';
    execute $q$select cron.unschedule(jobid) from cron.job where jobname = 'studio-housekeeping'$q$;
    execute $q$select cron.schedule('studio-housekeeping', '15 6 * * *', 'select app_private.housekeeping()')$q$;
  exception when others then
    raise notice 'pg_cron scheduling skipped (%): run app_private.housekeeping() manually or schedule it in the dashboard.', sqlerrm;
  end;
end $cron$;

commit;
