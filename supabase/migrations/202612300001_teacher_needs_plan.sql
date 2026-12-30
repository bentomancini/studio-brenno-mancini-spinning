-- O professor só reserva para aluno com plano válido ou aulas restantes (testes em tests/integration/teacher-admin.test.ts).
--
--  1. Vale quando o Studio exige plano para reservar. Bento e Brenno continuam reservando para qualquer aluno.
--  2. Se o aluno tem pacote, a aula sai do saldo dele, como sempre. Aulas recebidas de outra pessoa também valem.
--  3. "Reserve até o dia anterior" (mensal) continua sendo regra só do aluno: o professor reserva no mesmo dia
--     para quem tem o mensal válido.
--  4. Reservas que já existem não mudam, e o professor continua podendo cancelar.
--
-- Rode depois da 202612290003; se rodar aquela de novo, rode esta em seguida. Uma transação; seguro rodar de novo.
-- Pode ser aplicada antes ou depois do deploy.
begin;

do $$ begin
  if to_regprocedure('app_private.credit_source(uuid,timestamptz)') is null or to_regprocedure('app_private.sees_finance(uuid)') is null then
    raise exception 'Rode antes o arquivo 202612290003_shared_classes.sql. Nada foi mudado.';
  end if;
end $$;

-- booking_reason (202612100001), só muda: quem reserva sem exigir plano são os donos, não todo admin.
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

-- spend_class_credit (202612290003), só muda a mesma regra, para o saldo que acaba no último instante.
create or replace function app_private.spend_class_credit() returns trigger
language plpgsql set search_path = '' as $$
declare c app_private.class_sessions; src record; begin
  if new.status <> 'confirmed' then return new; end if;
  select * into c from app_private.class_sessions where id=new.session_id;
  if app_private.period_allows(new.student_id,c.starts_at,c.timezone) then return new; end if;
  select * into src from app_private.credit_source(new.student_id,c.starts_at);
  if src.payment_id is null then
    -- O saldo existia na conferência e acabou agora. Só Bento e Brenno reservam para quem não tem plano; o
    -- professor ainda reserva no mesmo dia para quem tem o mensal.
    if auth.uid() is not null and not app_private.sees_finance(auth.uid()) and (select require_plan from app_private.billing_settings where singleton)
      and not (app_private.is_admin(auth.uid()) and app_private.period_allows(new.student_id,c.starts_at,c.timezone,true)) then
      raise exception using errcode='PT409',message='PLAN_REQUIRED'; end if;
    return new;
  end if;
  -- A gravação abaixo espera quem estiver mexendo no pacote; por isso a conferência vem de novo depois dela.
  insert into app_private.credit_uses(reservation_id,payment_id,gift_id) values(new.id,src.payment_id,src.gift_id);
  if src.gift_id is not null and (app_private.gift_left(src.gift_id) < 0
      or not exists (select 1 from app_private.plan_payments where id=src.payment_id and status='paid')) then
    raise exception using errcode='PT409',message='PLAN_REQUIRED'; end if;
  return new;
end $$;

revoke all on function app_private.booking_reason(uuid,uuid,boolean), app_private.spend_class_credit() from public, anon, authenticated, service_role;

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
