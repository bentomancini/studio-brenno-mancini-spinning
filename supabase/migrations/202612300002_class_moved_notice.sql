-- O Studio mudou o dia ou o horário de uma aula: quem já tem reserva é avisado por e-mail e no celular
-- (testes em tests/integration/class-moved.test.ts).
--
--  1. Só aula publicada, para um horário que ainda não passou, e só quem tem reserva confirmada.
--  2. Duas mudanças antes de o aviso sair viram um aviso só, do primeiro horário para o último. Se a aula voltar
--     ao horário que a pessoa conhece, não sai aviso.
--  3. A reserva continua valendo. O lembrete de 2 horas antes já acompanhava o horário novo (202612260002).
--
-- Rode depois da 202612290003; se rodar aquela de novo, rode esta em seguida. Uma transação; seguro rodar de novo.
-- Pode ser aplicada antes ou depois do deploy.
begin;

do $$ begin
  if to_regprocedure('app_private.credit_source(uuid,timestamptz)') is null then
    raise exception 'Rode antes o arquivo 202612290003_shared_classes.sql. Nada foi mudado.';
  end if;
end $$;

alter table app_private.notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table app_private.notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received','session_moved'));
alter table app_private.notification_outbox drop constraint if exists notification_outbox_shape_check;
alter table app_private.notification_outbox add constraint notification_outbox_shape_check check (case kind
  when 'session_cancelled' then session_id is not null and reservation_id is not null
  when 'class_reminder' then session_id is not null and reservation_id is not null
  when 'payment_confirmed' then payment_id is not null
  when 'plan_expiring' then payment_id is not null
  when 'waitlist_spot' then session_id is not null and waitlist_id is not null
  when 'class_message' then session_id is not null and message_id is not null
  when 'classes_received' then payment_id is not null and payload ? 'credits'
  when 'session_moved' then session_id is not null and reservation_id is not null and payload ? 'from'
  else false end);

-- Um aviso por reserva: o de uma mudança anterior sai e entra outro, com identificador novo (o provedor de e-mail
-- recusa um repetido). known: o horário que a pessoa conhece, quando o aviso anterior ainda não tinha saído.
create or replace function app_private.enqueue_session_moved() returns trigger
language plpgsql set search_path = '' as $$
declare known jsonb;
begin
  with gone as (
    delete from app_private.notification_outbox o where o.kind = 'session_moved' and o.session_id = new.id
    returning o.reservation_id, o.payload->'from' as known_at,
      o.done_at is null and o.email_state = 'pending' and o.push_state = 'pending' and (o.locked_until is null or o.locked_until < now()) as unsent
  ) select coalesce(jsonb_object_agg(reservation_id, known_at) filter (where unsent), '{}') into known from gone;
  if new.status = 'published' and new.starts_at > now() then
    insert into app_private.notification_outbox(kind, student_id, user_id, session_id, reservation_id, payload)
    select 'session_moved', r.student_id, st.user_id, new.id, r.id, jsonb_build_object('from', coalesce((known->>(r.id::text))::timestamptz, old.starts_at))
    from app_private.reservations r join app_private.students st on st.id = r.student_id and st.archived_at is null
    where r.session_id = new.id and r.status = 'confirmed'
      and coalesce((known->>(r.id::text))::timestamptz, old.starts_at) <> new.starts_at;
  end if;
  return null;
end $$;
drop trigger if exists studio_enqueue_session_moved on app_private.class_sessions;
create trigger studio_enqueue_session_moved after update of starts_at on app_private.class_sessions
  for each row when (old.starts_at is distinct from new.starts_at) execute function app_private.enqueue_session_moved();

-- studio_notifications_dispatch (202612290003), só muda: session_moved, e quem acabou de saber do horário novo não
-- recebe também o lembrete.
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
          or e#>>'{}' not in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received','session_moved')) then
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
      -- Told about the new time just now: that notice already says when the class is.
      and not exists(select 1 from app_private.notification_outbox m where m.kind='session_moved' and m.reservation_id=r.id
        and m.created_at > s.starts_at-interval '2 hours 15 minutes')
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
      (o.kind in ('class_reminder','session_moved') and exists(select 1 from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
        where r.id=o.reservation_id and (r.status<>'confirmed' or s.status<>'published' or s.starts_at<=now())))
      -- A voided/changed payment: nothing to announce.
      or (o.kind='payment_confirmed' and exists(select 1 from app_private.plan_payments p where p.id=o.payment_id and p.status<>'paid'))
      or (o.kind='plan_expiring' and exists(select 1 from app_private.plan_payments p where p.id=o.payment_id and (p.status<>'paid' or p.expires_at<=now()
        or exists(select 1 from app_private.plan_payments q where q.student_id=p.student_id and q.id<>p.id and q.status='paid' and q.expires_at>p.expires_at))))
      -- The spot is gone, the student left/reserved, or the class is no longer bookable.
      or (o.kind='waitlist_spot' and exists(select 1 from app_private.waitlist w join app_private.class_sessions s on s.id=w.session_id
        where w.id=o.waitlist_id and (w.left_at is not null or s.status<>'published' or s.starts_at<=now()
          or s.capacity <= (select count(*) from app_private.reservations r where r.session_id=s.id and r.status='confirmed'))))
      or (o.kind='class_message' and exists(select 1 from app_private.class_sessions s where s.id=o.session_id and s.status<>'published'))
      -- Taken back, or the pack was undone, before the notice left.
      or (o.kind='classes_received' and not exists(select 1 from app_private.credit_gifts g join app_private.plan_payments p on p.id=g.payment_id
        where g.payment_id=o.payment_id and g.student_id=o.student_id and g.credits>0 and p.status='paid' and p.expires_at>now())));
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
        'movedFrom',case when o.kind='session_moved' then o.payload->>'from' end,
        'payment',case when pp.id is not null then jsonb_build_object('id',pp.id,'planName',pp.plan_name,'kind',pp.kind,
          'classCredits',pp.class_credits,'creditsLeft',case when pp.kind='credits' then app_private.credits_left(pp.id) end,
          'startsAt',pp.starts_at,'expiresAt',pp.expires_at,'method',to_jsonb(pp)->>'method') end,
        'message',case when m.id is not null then jsonb_build_object('text',m.body) end,
        'received',case when o.kind='classes_received' then jsonb_build_object('from',(select app_private.short_name(g.full_name) from app_private.students g where g.id=pp.student_id),
          'credits',(o.payload->>'credits')::integer) end,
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

revoke all on function app_private.enqueue_session_moved() from public, anon, authenticated, service_role;
revoke all on function public.studio_notifications_dispatch(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_notifications_dispatch(text,jsonb) to service_role;

-- Mesmo repasse de dono de 202612110002.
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
    execute format('grant execute on function app_private.housekeeping(), app_private.schedule_notifications() to %I', current_user);
  end if;
end $owner$;

commit;
