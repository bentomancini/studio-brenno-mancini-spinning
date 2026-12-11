-- Waitlist, class messages and more notices (2026-12-11).
--
-- Applied on top of 202612100002 (in production, with a live outbox and the
-- 5-minute dispatcher job) and of 202612110001 (payments: method/voided).
-- Nothing pending is lost: the outbox is only widened (new nullable columns,
-- new kinds, a wider check); existing rows, the unique (kind, reservation_id)
-- constraint used by session_cancelled/class_reminder and the cron job stay.
--
-- New outbox kinds:
--   payment_confirmed: trigger on plan_payments when a payment becomes 'paid'
--     (admin confirm, or a payment created already paid). Transactional.
--   plan_expiring    : enqueued by the dispatcher 'claim' (08:00-20:59 in
--     São Paulo), once per payment, when it expires within 3 days and no
--     other valid plan follows it. Respects profiles.email_reminders.
--   waitlist_spot    : a spot opened in a full class (reservation cancelled or
--     capacity increased): every waitlisted student not yet told about this
--     opening is notified. Transactional.
--   class_message    : an administrator message to every confirmed
--     reservation of a class (max 5 per class per local day). Transactional.
-- Waitlist: app_private.waitlist + public.studio_waitlist(join|leave|admin.list).
-- session_dto gains 'waitlist'. housekeeping() also drops old waitlist rows.
-- claim hands out the new kinds only to dispatchers that list them in
-- 'kinds' (the code deployed before this migration does not), so code and
-- migration can go live in any order.
--
-- Safe to re-run. Owner/grants follow 202612100002.
begin;

-- 1. Waitlist and class messages.
create table if not exists app_private.waitlist (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references app_private.class_sessions(id),
  student_id uuid not null references app_private.students(id),
  created_at timestamptz not null default now(),
  -- Last time this entry was told a spot opened (null = never).
  notified_at timestamptz,
  -- Left by the student, reserved, or the class was cancelled/finished/started.
  left_at timestamptz
);
create unique index if not exists waitlist_active_uq on app_private.waitlist(session_id, student_id) where left_at is null;
create index if not exists waitlist_session_queue_idx on app_private.waitlist(session_id, created_at, id) where left_at is null;
create index if not exists waitlist_student_idx on app_private.waitlist(student_id);

create table if not exists app_private.class_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references app_private.class_sessions(id),
  author_id uuid not null references app_private.profiles(id),
  body text not null check (length(body) between 5 and 500),
  recipients integer not null default 0 check (recipients >= 0),
  created_at timestamptz not null default now()
);
create index if not exists class_messages_session_idx on app_private.class_messages(session_id, created_at);

alter table app_private.waitlist enable row level security;
alter table app_private.class_messages enable row level security;
revoke all on app_private.waitlist, app_private.class_messages from public, anon, authenticated, service_role;

-- 2. Outbox: new kinds and references. Old rows keep session+reservation.
alter table app_private.notification_outbox alter column session_id drop not null;
alter table app_private.notification_outbox alter column reservation_id drop not null;
alter table app_private.notification_outbox add column if not exists payment_id uuid references app_private.plan_payments(id);
-- Waitlist rows are deleted by housekeeping after 30 days, like the outbox.
alter table app_private.notification_outbox add column if not exists waitlist_id uuid references app_private.waitlist(id) on delete cascade;
alter table app_private.notification_outbox add column if not exists message_id uuid references app_private.class_messages(id);
alter table app_private.notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table app_private.notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message'));
alter table app_private.notification_outbox drop constraint if exists notification_outbox_shape_check;
alter table app_private.notification_outbox add constraint notification_outbox_shape_check check (case kind
  when 'session_cancelled' then session_id is not null and reservation_id is not null
  when 'class_reminder' then session_id is not null and reservation_id is not null
  when 'payment_confirmed' then payment_id is not null
  when 'plan_expiring' then payment_id is not null
  when 'waitlist_spot' then session_id is not null and waitlist_id is not null
  when 'class_message' then session_id is not null and message_id is not null
  else false end);
-- unique (kind, reservation_id) still covers session_cancelled/class_reminder
-- (the new kinds leave reservation_id null). One row per payment and kind;
-- one per waitlist entry per opening (an opening is one transaction); one per
-- message and student.
create unique index if not exists notification_outbox_payment_confirmed_uq on app_private.notification_outbox(payment_id) where kind = 'payment_confirmed';
create unique index if not exists notification_outbox_plan_expiring_uq on app_private.notification_outbox(payment_id) where kind = 'plan_expiring';
create unique index if not exists notification_outbox_waitlist_spot_uq on app_private.notification_outbox(waitlist_id, created_at) where kind = 'waitlist_spot';
create unique index if not exists notification_outbox_class_message_uq on app_private.notification_outbox(message_id, student_id) where kind = 'class_message';
create index if not exists notification_outbox_waitlist_idx on app_private.notification_outbox(waitlist_id) where waitlist_id is not null;

-- 3. payment_confirmed. Fires for confirm (pending -> paid) and for payments
-- inserted already paid (manual/courtesy). Does not depend on the payment
-- method column: the dispatcher reads it, when present, from the row as JSON.
create or replace function app_private.enqueue_payment_confirmed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status <> 'paid' or (tg_op = 'UPDATE' and old.status = 'paid') then return new; end if;
  insert into app_private.notification_outbox(kind,student_id,user_id,payment_id)
  select 'payment_confirmed',st.id,st.user_id,new.id from app_private.students st where st.id=new.student_id
  on conflict (payment_id) where kind='payment_confirmed' do nothing;
  return new;
end $$;
drop trigger if exists studio_enqueue_payment_confirmed on app_private.plan_payments;
create trigger studio_enqueue_payment_confirmed after insert or update of status on app_private.plan_payments
for each row when (new.status = 'paid')
execute function app_private.enqueue_payment_confirmed();

-- plan_expiring: paid plans that expire within 3 days with no other paid plan
-- valid after them; once per payment (unique index). Plans of 3 days or less
-- are skipped (the confirmation already says until when). Called by claim.
create or replace function app_private.enqueue_plan_expiring() returns integer
language plpgsql set search_path = '' as $$
declare n integer;
begin
  insert into app_private.notification_outbox(kind,student_id,user_id,payment_id)
  select 'plan_expiring',p.student_id,st.user_id,p.id
  from app_private.plan_payments p
  join app_private.students st on st.id=p.student_id and st.archived_at is null
  where p.status='paid' and p.duration_days > 3 and p.expires_at > now() and p.expires_at <= now()+interval '3 days'
    and not exists(select 1 from app_private.plan_payments q where q.student_id=p.student_id and q.id<>p.id
      and q.status='paid' and q.expires_at > p.expires_at)
  on conflict (payment_id) where kind='plan_expiring' do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- 4. Waitlist notices. p_was_full: the class had no spot right before this
-- change, so this is a NEW opening and everybody on the list is told again;
-- otherwise only entries never told are (a spot was already open).
create or replace function app_private.waitlist_notify(p_session uuid, p_was_full boolean) returns integer
language plpgsql set search_path = '' as $$
declare s app_private.class_sessions; n integer;
begin
  select * into s from app_private.class_sessions where id=p_session;
  if not found or s.status <> 'published' or s.starts_at <= now()
    or s.capacity <= (select count(*) from app_private.reservations where session_id=s.id and status='confirmed') then
    return 0;
  end if;
  with targets as (
    update app_private.waitlist w set notified_at=now()
    where w.session_id=s.id and w.left_at is null and (p_was_full or w.notified_at is null)
    returning w.id, w.student_id
  )
  insert into app_private.notification_outbox(kind,student_id,user_id,session_id,waitlist_id)
  select 'waitlist_spot',t.student_id,st.user_id,s.id,t.id
  from targets t join app_private.students st on st.id=t.student_id and st.archived_at is null
  on conflict (waitlist_id, created_at) where kind='waitlist_spot' do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- Reserving removes the student from the list; a cancelled reservation of a
-- published future class may open a spot.
create or replace function app_private.waitlist_on_reservation() returns trigger
language plpgsql set search_path = '' as $$
declare cap integer; n integer;
begin
  if tg_op = 'INSERT' then
    if new.status = 'confirmed' then
      update app_private.waitlist set left_at=now() where session_id=new.session_id and student_id=new.student_id and left_at is null;
    end if;
  elsif old.status = 'confirmed' and new.status = 'cancelled' then
    select capacity into cap from app_private.class_sessions where id=new.session_id;
    select count(*) into n from app_private.reservations where session_id=new.session_id and status='confirmed';
    perform app_private.waitlist_notify(new.session_id, n + 1 >= cap);
  end if;
  return new;
end $$;
drop trigger if exists studio_waitlist_on_reservation on app_private.reservations;
create trigger studio_waitlist_on_reservation after insert or update of status on app_private.reservations
for each row execute function app_private.waitlist_on_reservation();

-- A cancelled/completed class closes its list (its reservations are cancelled
-- after the class row changes, so no spot notice goes out); more capacity in a
-- published future class may open spots.
create or replace function app_private.waitlist_on_session() returns trigger
language plpgsql set search_path = '' as $$
declare n integer;
begin
  if new.status in ('cancelled','completed') then
    update app_private.waitlist set left_at=now() where session_id=new.id and left_at is null;
  elsif new.status = 'published' and new.capacity > old.capacity then
    select count(*) into n from app_private.reservations where session_id=new.id and status='confirmed';
    perform app_private.waitlist_notify(new.id, n >= old.capacity);
  end if;
  return new;
end $$;
drop trigger if exists studio_waitlist_on_session on app_private.class_sessions;
create trigger studio_waitlist_on_session after update of status, capacity on app_private.class_sessions
for each row execute function app_private.waitlist_on_session();

-- An archived (or anonymized, which archives) student leaves every list.
create or replace function app_private.waitlist_on_student_archived() returns trigger
language plpgsql set search_path = '' as $$
begin
  update app_private.waitlist set left_at=now() where student_id=new.id and left_at is null;
  return new;
end $$;
drop trigger if exists studio_waitlist_on_student_archived on app_private.students;
create trigger studio_waitlist_on_student_archived after update of archived_at on app_private.students
for each row when (new.archived_at is not null and old.archived_at is null)
execute function app_private.waitlist_on_student_archived();

-- 5. Session DTO (202612100001) + waitlist of the published future class.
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
    'waitlist',(select jsonb_build_object('joined',coalesce(bool_or(q.student_id=st.id),false),
        'position',min(q.pos) filter (where q.student_id=st.id),'size',count(*))
      from (select w.student_id,row_number() over (order by w.created_at,w.id) pos from app_private.waitlist w
        where w.session_id=s.id and w.left_at is null and s.status='published' and s.starts_at>now()) q),
    'asOf',statement_timestamp())
  from app_private.class_sessions s join app_private.instructors i on i.id=s.instructor_id
  left join app_private.students st on st.user_id=p_actor
  cross join lateral (select app_private.booking_reason(s.id,st.id) code) reason
  where s.id=p_id
$$;

-- 6. Waitlist RPC (authenticated). join/leave bind the expected actor.
-- Lock order as in booking: student row, then class row.
create or replace function public.studio_waitlist(p_action text, p_session uuid, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st app_private.students; c app_private.class_sessions; w app_private.waitlist; pos integer; total integer;
begin
  if p_action = 'admin.list' then
    if not app_private.is_admin(u) then raise exception using errcode='PT403',message='FORBIDDEN'; end if;
    if not exists(select 1 from app_private.class_sessions where id=p_session) then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    return jsonb_build_object('items',(select coalesce(jsonb_agg(jsonb_build_object('studentId',w2.student_id,'studentName',s2.full_name,
        'createdAt',w2.created_at,'notifiedAt',w2.notified_at) order by w2.created_at,w2.id),'[]')
      from app_private.waitlist w2 join app_private.students s2 on s2.id=w2.student_id
      where w2.session_id=p_session and w2.left_at is null));
  end if;
  if p_action not in ('join','leave') or p_session is null then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  perform app_private.require_expected_actor(p_expected_actor,u);
  select * into st from app_private.students where user_id=u for update;
  if not found or st.archived_at is not null then raise exception using errcode='PT409',message='STUDENT_INACTIVE'; end if;
  select * into c from app_private.class_sessions where id=p_session for update;
  if not found or (c.status='draft' and not app_private.is_admin(u)) then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
  if p_action = 'leave' then
    update app_private.waitlist set left_at=now() where session_id=c.id and student_id=st.id and left_at is null;
    if found then perform app_private.audit(u,'waitlist.leave',c.id); end if;
    return jsonb_build_object('joined',false);
  end if;
  select * into w from app_private.waitlist where session_id=c.id and student_id=st.id and left_at is null;
  if not found then
    if c.status <> 'published' or c.starts_at <= now() then raise exception using errcode='PT409',message='SESSION_NOT_BOOKABLE'; end if;
    if exists(select 1 from app_private.reservations where session_id=c.id and student_id=st.id and status='confirmed') then
      raise exception using errcode='PT409',message='ALREADY_RESERVED'; end if;
    -- A new statement after the class lock (READ COMMITTED): sees committed bookings.
    if (select count(*) from app_private.reservations where session_id=c.id and status='confirmed') < c.capacity then
      raise exception using errcode='PT409',message='SESSION_NOT_FULL'; end if;
    insert into app_private.waitlist(session_id,student_id) values(c.id,st.id) returning * into w;
    perform app_private.audit(u,'waitlist.join',c.id);
  end if;
  select count(*) filter (where (x.created_at,x.id) <= (w.created_at,w.id)), count(*) into pos,total
  from app_private.waitlist x where x.session_id=c.id and x.left_at is null;
  return jsonb_build_object('joined',true,'position',pos,'size',total);
end $$;

-- 7. Class message (administrators). Idempotency-Key through
-- idempotency_operations (same table and rules as bookings).
create or replace function public.studio_class_message(p_session uuid, p_body jsonb, p_key text, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); c app_private.class_sessions; op app_private.idempotency_operations;
  req jsonb; txt text; msg uuid; n integer; res jsonb;
begin
  perform app_private.require_expected_actor(p_expected_actor,u);
  if p_key is null or length(p_key) not between 8 and 128 or p_key !~ '^[A-Za-z0-9_-]+$' then
    raise exception using errcode='PT422',message='IDEMPOTENCY_KEY_REQUIRED'; end if;
  perform app_private.keys(p_body,array['text'],array['text']);
  if jsonb_typeof(p_body->'text') <> 'string' then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  txt := btrim(p_body->>'text');
  if length(txt) not between 5 and 500 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  req := jsonb_build_object('action','admin.sessions.message','id',p_session,'body',jsonb_build_object('text',txt));
  insert into app_private.idempotency_operations(actor_id,key,request) values(u,p_key,req) on conflict do nothing;
  select * into op from app_private.idempotency_operations where actor_id=u and key=p_key for update;
  if op.request <> req then raise exception using errcode='PT409',message='IDEMPOTENCY_CONFLICT'; end if;
  if op.outcome is not null then return op.result; end if;
  select * into c from app_private.class_sessions where id=p_session for update;
  if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
  if c.status <> 'published' or c.ends_at <= now() then raise exception using errcode='PT409',message='SESSION_NOT_BOOKABLE'; end if;
  if (select count(*) from app_private.class_messages m where m.session_id=c.id
      and (m.created_at at time zone c.timezone)::date = (now() at time zone c.timezone)::date) >= 5 then
    raise exception using errcode='PT409',message='MESSAGE_LIMIT'; end if;
  insert into app_private.class_messages(session_id,author_id,body) values(c.id,u,txt) returning id into msg;
  insert into app_private.notification_outbox(kind,student_id,user_id,session_id,message_id)
  select 'class_message',r.student_id,st.user_id,c.id,msg
  from app_private.reservations r join app_private.students st on st.id=r.student_id and st.archived_at is null
  where r.session_id=c.id and r.status='confirmed'
  on conflict (message_id, student_id) where kind='class_message' do nothing;
  get diagnostics n = row_count;
  update app_private.class_messages set recipients=n where id=msg;
  perform app_private.audit(u,'session.message',c.id,jsonb_build_object('messageId',msg,'recipients',n));
  res := jsonb_build_object('queued',n);
  update app_private.idempotency_operations set outcome='applied',result=res where actor_id=u and key=p_key;
  return res;
end $$;

-- 8. Dispatcher (202612100002) + new kinds, plan_expiring enqueue, stale rules
-- for the new kinds, and lists of classes that already started are closed.
-- claim accepts 'kinds': the kinds the calling dispatcher knows how to send.
-- Without it (the code deployed before this migration) only the original kinds
-- are handed out, so the migration and the code can be deployed in any order;
-- other kinds wait (and are given up after 24 h like any item).
create or replace function public.studio_notifications_dispatch(p_action text, p_body jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare lim integer; ids uuid[]; result jsonb; n integer; known text[];
begin
  if p_action='claim' then
    perform app_private.keys(p_body,array['limit','kinds']);
    lim := coalesce((p_body->>'limit')::integer,10);
    if lim not between 1 and 50 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    if p_body ? 'kinds' then
      if jsonb_typeof(p_body->'kinds') <> 'array' or jsonb_array_length(p_body->'kinds') not between 1 and 20
        or exists(select 1 from jsonb_array_elements(p_body->'kinds') e where jsonb_typeof(e) <> 'string'
          or e#>>'{}' not in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message')) then
        raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
      select array_agg(e) into known from jsonb_array_elements_text(p_body->'kinds') e;
    else
      known := array['session_cancelled','class_reminder'];
    end if;
    -- 1. Due reminders (idempotent through unique(kind,reservation_id)).
    insert into app_private.notification_outbox(kind,student_id,user_id,session_id,reservation_id)
    select 'class_reminder',r.student_id,st.user_id,s.id,r.id
    from app_private.class_sessions s
    join app_private.reservations r on r.session_id=s.id and r.status='confirmed'
    join app_private.students st on st.id=r.student_id and st.archived_at is null
    where s.status='published' and s.starts_at > now() and s.starts_at <= now()+interval '2 hours'
      and r.created_at <= s.starts_at-interval '2 hours 15 minutes'
    on conflict (kind,reservation_id) do nothing;
    -- 1b. Plan renewal reminders, only in daytime (08:00-20:59 in the Studio's zone).
    if extract(hour from now() at time zone 'America/Sao_Paulo') between 8 and 20 then
      perform app_private.enqueue_plan_expiring();
    end if;
    -- 1c. A class that started closes its waitlist.
    update app_private.waitlist w set left_at=now() from app_private.class_sessions s
    where s.id=w.session_id and w.left_at is null and s.starts_at<=now();
    -- 2. Notices that no longer make sense are closed without sending.
    update app_private.notification_outbox o set done_at=now(),locked_until=null,last_error='stale',
      email_state=case when o.email_state='pending' then 'skipped' else o.email_state end,
      push_state=case when o.push_state='pending' then 'skipped' else o.push_state end
    where o.done_at is null and (
      (o.kind='class_reminder' and exists(select 1 from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
        where r.id=o.reservation_id and (r.status<>'confirmed' or s.status<>'published' or s.starts_at<=now())))
      -- A voided/changed payment: nothing to announce.
      or (o.kind='payment_confirmed' and exists(select 1 from app_private.plan_payments p where p.id=o.payment_id and p.status<>'paid'))
      or (o.kind='plan_expiring' and exists(select 1 from app_private.plan_payments p where p.id=o.payment_id and (p.status<>'paid' or p.expires_at<=now()
        or exists(select 1 from app_private.plan_payments q where q.student_id=p.student_id and q.id<>p.id and q.status='paid' and q.expires_at>p.expires_at))))
      -- The spot is gone, the student left/reserved, or the class is no longer bookable.
      or (o.kind='waitlist_spot' and exists(select 1 from app_private.waitlist w join app_private.class_sessions s on s.id=w.session_id
        where w.id=o.waitlist_id and (w.left_at is not null or s.status<>'published' or s.starts_at<=now()
          or s.capacity <= (select count(*) from app_private.reservations r where r.session_id=s.id and r.status='confirmed'))))
      or (o.kind='class_message' and exists(select 1 from app_private.class_sessions s where s.id=o.session_id and s.status<>'published')));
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
        and (locked_until is null or locked_until<now()) and kind=any(known)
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
            when o.kind in ('class_reminder','plan_expiring') and not coalesce(p.email_reminders,true) then null
            else coalesce(au.email,st.contact_email) end,
          'emailOptOut',o.kind in ('class_reminder','plan_expiring') and not coalesce(p.email_reminders,true)),
        'session',case when s.id is not null then jsonb_build_object('id',s.id,'title',s.title,'startsAt',s.starts_at,'timezone',s.timezone,
          'cancelUntil',(select case when cfg.policies->'cancellation'->>'mode'='restricted'
            then s.starts_at-make_interval(mins=>(cfg.policies->'cancellation'->>'minNoticeMinutes')::integer) end
            from app_private.settings cfg where cfg.singleton)) end,
        'bikeLabel',b.label,
        'charge',o.payload->>'charge',
        'payment',case when pp.id is not null then jsonb_build_object('id',pp.id,'planName',pp.plan_name,'kind',pp.kind,
          'classCredits',pp.class_credits,'creditsLeft',case when pp.kind='credits' then app_private.credits_left(pp.id) end,
          'startsAt',pp.starts_at,'expiresAt',pp.expires_at,'method',to_jsonb(pp)->>'method') end,
        'message',case when m.id is not null then jsonb_build_object('text',m.body) end,
        'push',case when o.push_state='pending' and o.user_id is not null then
          (select coalesce(jsonb_agg(jsonb_build_object('endpoint',ps.endpoint,'p256dh',ps.p256dh,'auth',ps.auth) order by ps.created_at,ps.id),'[]')
           from app_private.push_subscriptions ps where ps.user_id=o.user_id) else '[]'::jsonb end) item
      from app_private.notification_outbox o
      join app_private.students st on st.id=o.student_id
      left join app_private.class_sessions s on s.id=o.session_id
      left join app_private.reservations r on r.id=o.reservation_id
      left join app_private.bikes b on b.id=r.bike_id
      left join app_private.plan_payments pp on pp.id=o.payment_id
      left join app_private.class_messages m on m.id=o.message_id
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

-- 9. Retention (202612100002) + waitlist rows of classes ended 30+ days ago.
create or replace function app_private.housekeeping() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare n_rate integer; n_recovery integer; n_idem integer; n_guards integer; n_outbox integer; n_waitlist integer;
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
  -- Notices of these entries were created before the class, so they are gone above
  -- (the FK cascades anyway).
  delete from app_private.waitlist w using app_private.class_sessions s
  where s.id=w.session_id and s.ends_at < now()-interval '30 days';
  get diagnostics n_waitlist = row_count;
  return jsonb_build_object('rateLimits',n_rate,'recoveryGrants',n_recovery,'idempotencyOperations',n_idem,'sessionGuards',n_guards,
    'notificationOutbox',n_outbox,'waitlist',n_waitlist);
end $$;

revoke all on function app_private.enqueue_payment_confirmed(), app_private.enqueue_plan_expiring(), app_private.waitlist_notify(uuid,boolean),
  app_private.waitlist_on_reservation(), app_private.waitlist_on_session(), app_private.waitlist_on_student_archived(), app_private.session_dto(uuid,uuid),
  app_private.housekeeping() from public, anon, authenticated, service_role;
revoke all on function public.studio_waitlist(text,uuid,uuid), public.studio_class_message(uuid,jsonb,text,uuid),
  public.studio_notifications_dispatch(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_waitlist(text,uuid,uuid), public.studio_class_message(uuid,jsonb,text,uuid) to authenticated;
grant execute on function public.studio_notifications_dispatch(text,jsonb) to service_role;

-- Same owner handover as 202612100002: new objects follow the existing Studio code.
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

commit;
