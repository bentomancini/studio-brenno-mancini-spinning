-- Mensal ilimitado: falta sem cancelar (testes em tests/integration/monthly-absences.test.ts).
--
--  1. Conta a falta marcada como "Faltou" em aula feita pelo mensal (não pelo pacote), no mês da aula, na ordem em
--     que foi marcada. Só aulas a partir do momento em que este arquivo roda pela primeira vez: falta antiga não conta.
--  2. Na 1ª e na 2ª do mês o aluno é avisado por e-mail e no celular. Na 3ª as reservas dele ficam pausadas por
--     7 dias, contados de quando a falta foi marcada, e ele também é avisado. Depois da pausa a contagem recomeça:
--     mais 3 faltas no mês, mais 7 dias. Falta em aula de dentro da pausa (reservada antes dela) não conta.
--  3. O aviso só sai depois que a aula termina e 10 minutos depois da marcação. Desmarcar antes disso: não sai.
--  4. Pausado, o aluno não reserva aula coberta pelo mensal, nem o professor por ele. Bento e Brenno reservam.
--     As reservas que já existem continuam valendo. Desmarcar um "Faltou" tira a pausa.
--
-- Rode depois da 202612300002; se rodar de novo a 202612290003, a 202612300001 ou a 202612300002, rode esta em
-- seguida. Uma transação; seguro rodar de novo. Pode ser aplicada antes ou depois do deploy.
begin;

do $$ begin
  if to_regprocedure('app_private.enqueue_session_moved()') is null or to_regprocedure('app_private.sees_finance(uuid)') is null then
    raise exception 'Rode antes os arquivos 202612300001_teacher_needs_plan.sql e 202612300002_class_moved_notice.sql. Nada foi mudado.';
  end if;
end $$;

-- Desde quando a regra vale. Rodar de novo não muda a data.
alter table app_private.billing_settings add column if not exists absence_rule_since timestamptz not null default now();

-- As faltas que contam, de 1 a 3 dentro do mês da aula (no fuso do Studio). paused_until: só na terceira, que zera a
-- contagem. Na ordem da marcação, para uma falta marcada depois nunca mudar o número das que já foram avisadas.
create or replace function app_private.monthly_absences(p_student uuid) returns table(reservation_id uuid, n integer, paused_until timestamptz)
language plpgsql stable set search_path = '' as $$
declare f record; counts jsonb := '{}'; off_until timestamptz;
begin
  for f in
    select r.id, a.marked_at, c.starts_at, to_char(c.starts_at at time zone 'America/Sao_Paulo', 'YYYY-MM') class_month
    from app_private.reservations r
    join app_private.attendance a on a.reservation_id = r.id and a.status = 'absent'
    join app_private.class_sessions c on c.id = r.session_id and c.status <> 'cancelled'
    where r.student_id = p_student and r.status = 'confirmed'
      and c.starts_at >= (select s.absence_rule_since from app_private.billing_settings s where s.singleton)
      and not exists (select 1 from app_private.credit_uses u where u.reservation_id = r.id)
      and app_private.period_allows(p_student, c.starts_at, c.timezone, true)
    order by a.marked_at, r.id
  loop
    continue when f.starts_at < off_until;
    reservation_id := f.id; n := coalesce((counts->>f.class_month)::integer, 0) + 1; paused_until := null;
    if n = 3 then
      off_until := f.marked_at + interval '7 days'; paused_until := off_until; counts := '{}';
    else
      counts := counts || jsonb_build_object(f.class_month, n);
    end if;
    return next;
  end loop;
end $$;
create or replace function app_private.booking_paused_until(p_student uuid) returns timestamptz
language sql stable set search_path = '' as $$
  select max(paused_until) from app_private.monthly_absences(p_student) where paused_until > now()
$$;
-- Só aula dentro da validade do mensal: depois que ele vence, um pacote pode ser usado normalmente.
create or replace function app_private.booking_paused(p_student uuid, p_starts timestamptz, p_zone text) returns boolean
language plpgsql stable set search_path = '' as $$
begin
  return app_private.period_allows(p_student, p_starts, p_zone, true) and app_private.booking_paused_until(p_student) is not null;
end $$;

-- booking_reason (202612300001), só muda: ABSENCE_PAUSE.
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
    -- Antes de "lotada": quem está com as reservas pausadas não é chamado para a lista de espera.
    if c.starts_at > now() and not app_private.sees_finance(auth.uid()) and app_private.booking_paused(p_student,c.starts_at,c.timezone) then return 'ABSENCE_PAUSE'; end if;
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
      and not app_private.sees_finance(auth.uid())
      and not app_private.period_allows(p_student,c.starts_at,c.timezone)
      and app_private.credit_payment(p_student,c.starts_at) is null
    then
      if not app_private.period_allows(p_student,c.starts_at,c.timezone,true) then return 'PLAN_REQUIRED'; end if;
      -- "Reserve até o dia anterior" continua valendo só para o aluno.
      if not app_private.is_admin(auth.uid()) then return 'PLAN_PREVIOUS_DAY'; end if;
    end if;
  end if;
  return null;
end $$;

-- waitlist_notify (202612260002), só muda: quem não pode reservar não é chamado para a vaga.
create or replace function app_private.waitlist_notify(p_session uuid, p_was_full boolean) returns integer
language plpgsql set search_path = '' as $$
declare s app_private.class_sessions; n integer; booked integer;
begin
  select * into s from app_private.class_sessions where id=p_session;
  select count(*) into booked from app_private.reservations where session_id=p_session and status='confirmed';
  if s.id is null or s.status <> 'published' or s.starts_at <= now() or s.capacity <= booked
    -- Only broken/unavailable bikes are left: that is not a spot.
    or (app_private.has_unavailable_bike(s.id) and app_private.bookable_bikes(s.id) <= booked) then
    return 0;
  end if;
  with targets as (
    update app_private.waitlist w set notified_at=now()
    where w.session_id=s.id and w.left_at is null and (p_was_full or w.notified_at is null)
      and not app_private.booking_paused(w.student_id,s.starts_at,s.timezone)
    returning w.id, w.student_id
  )
  insert into app_private.notification_outbox(kind,student_id,user_id,session_id,waitlist_id)
  select 'waitlist_spot',t.student_id,st.user_id,s.id,t.id
  from targets t join app_private.students st on st.id=t.student_id and st.archived_at is null
  on conflict (waitlist_id, created_at) where kind='waitlist_spot' do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- membership_dto (202612290003), só muda: pausedUntil.
create or replace function app_private.membership_dto(p_student uuid) returns jsonb
language sql stable set search_path = '' as $$
  with period as (
    select app_private.plan_valid_until(p_student) until
  ), packs as (
    select expires_at, app_private.credits_left(id) left_count, true own from app_private.plan_payments
    where student_id = p_student and status = 'paid' and kind = 'credits' and expires_at > now()
    union all
    select p.expires_at, app_private.gift_left(g.id), false from app_private.credit_gifts g join app_private.plan_payments p on p.id = g.payment_id
    where g.student_id = p_student and p.status = 'paid' and p.expires_at > now()
  ), credit as (
    select coalesce(sum(left_count), 0)::integer remaining, min(expires_at) filter (where left_count > 0) expires from packs
  )
  select jsonb_build_object(
    'status', case when period.until > now() or credit.remaining > 0 then 'active'
      when exists(select 1 from app_private.plan_payments where student_id = p_student and status = 'paid') then 'expired' else 'none' end,
    'validUntil', case when period.until > now() then period.until end,
    'planName', case when period.until > now() then (select plan_name from app_private.plan_payments where student_id = p_student and status = 'paid' and kind = 'period' order by expires_at desc, id limit 1) end,
    'bookUntilPreviousDay', coalesce((select book_until_previous_day from app_private.plan_payments where student_id = p_student and status = 'paid' and kind = 'period' and expires_at > now() order by starts_at, id limit 1), false),
    'credits', credit.remaining,
    'creditsExpireAt', credit.expires,
    'lastExpiredAt', (select max(expires_at) from app_private.plan_payments where student_id = p_student and status = 'paid' and expires_at <= now()),
    'creditsUsedUp', exists(select 1 from packs where own and left_count <= 0),
    'shared', app_private.shared_dto(p_student),
    'pausedUntil', case when period.until > now() then app_private.booking_paused_until(p_student) end,
    'pending', (select app_private.payment_dto(id) from app_private.plan_payments where student_id = p_student and status = 'pending'))
  from period, credit
$$;

alter table app_private.notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table app_private.notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received','session_moved','absence_notice'));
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
  when 'absence_notice' then session_id is not null and reservation_id is not null
  else false end);

-- Um aviso por falta. Desmarcou antes de sair: o aviso some. Desmarcou e marcou de novo depois de sair: não repete.
create or replace function app_private.enqueue_absence_notice() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or new.status <> 'absent' then
    delete from app_private.notification_outbox where kind = 'absence_notice' and done_at is null and email_state = 'pending' and push_state = 'pending'
      and (locked_until is null or locked_until < now()) and reservation_id = case when tg_op = 'DELETE' then old.reservation_id else new.reservation_id end;
    return null;
  end if;
  insert into app_private.notification_outbox(kind, student_id, user_id, session_id, reservation_id)
  select 'absence_notice', r.student_id, st.user_id, r.session_id, r.id
  from app_private.reservations r join app_private.students st on st.id = r.student_id and st.archived_at is null
  where r.id = new.reservation_id and exists (select 1 from app_private.monthly_absences(r.student_id) a where a.reservation_id = r.id)
  on conflict (kind, reservation_id) do nothing;
  return null;
end $$;
drop trigger if exists studio_enqueue_absence_notice on app_private.attendance;
create trigger studio_enqueue_absence_notice after insert or delete or update of status on app_private.attendance
  for each row execute function app_private.enqueue_absence_notice();

-- studio_notifications_dispatch (202612300002), só muda: absence_notice.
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
          or e#>>'{}' not in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received','session_moved','absence_notice')) then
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
        where g.payment_id=o.payment_id and g.student_id=o.student_id and g.credits>0 and p.status='paid' and p.expires_at>now()))
      -- No longer an absence that counts.
      or (o.kind='absence_notice' and not exists(select 1 from app_private.monthly_absences(o.student_id) a where a.reservation_id=o.reservation_id)));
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
        -- "Faltou" may be a slip, or the student may still arrive: only after the class, and 10 minutes after the mark.
        and (kind<>'absence_notice' or (created_at<=now()-interval '10 minutes'
          and exists(select 1 from app_private.class_sessions e where e.id=session_id and e.ends_at<=now())))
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
        -- afterPause: the month already had a pause, so this "first" is not the first of the month.
        'absence',case when o.kind='absence_notice' then (select jsonb_build_object('number',a.n,'pausedUntil',a.paused_until,
            'afterPause',exists(select 1 from app_private.monthly_absences(o.student_id) q join app_private.reservations qr on qr.id=q.reservation_id
              join app_private.class_sessions qs on qs.id=qr.session_id where q.paused_until<=s.starts_at
                and date_trunc('month',qs.starts_at at time zone 'America/Sao_Paulo')=date_trunc('month',s.starts_at at time zone 'America/Sao_Paulo')))
          from app_private.monthly_absences(o.student_id) a where a.reservation_id=o.reservation_id) end,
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

revoke all on function app_private.monthly_absences(uuid), app_private.booking_paused_until(uuid), app_private.booking_paused(uuid,timestamptz,text),
  app_private.booking_reason(uuid,uuid,boolean), app_private.waitlist_notify(uuid,boolean), app_private.membership_dto(uuid),
  app_private.enqueue_absence_notice() from public, anon, authenticated, service_role;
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
