-- Correções da verificação geral de 20/12/2026 (testes de integração em tests/integration/bug-fixes.test.ts).
--
-- 1. Bike indisponível não cria mais "vaga fantasma": ao marcar uma bike como
--    indisponível, as aulas futuras com ela baixam a capacidade até as bikes
--    reserváveis (nunca abaixo das reservas confirmadas). E uma aula futura
--    publicada não pode ficar com capacidade maior que isso (BIKE_CAPACITY_CONFLICT,
--    checado no fim da transação, depois de o inventário da aula ser salvo).
-- 2/3. Mesmo com "Sem restrição", o aluno não reserva nem cancela pelo app uma aula que já
--    começou (SESSION_STARTED). O admin continua podendo (decisão do Studio, 20/12/2026).
-- 4. Asaas: pagamento em dobro sinalizado como paid_twice; pagamento de pedido
--    recusado libera o plano (o dinheiro entrou); de pedido desfeito ou de aluno
--    anonimizado fica para revisão. Links de pedidos que saíram de "pendente" são
--    listados para o servidor desativar (links.stale / links.closed).
-- 5. Desfazer um mensal puxa para trás os mensais pagos encadeados depois dele.
-- 6. Anonimizar o aluno cancela os pedidos pendentes dele.
-- 7. Só aula publicada que já começou pode ser marcada como concluída.
-- 8. Presença ("Veio"/"Faltou") só a partir do início da aula (ATTENDANCE_TOO_EARLY).
-- Uma transação; seguro rodar de novo.
begin;

-- 1a. Quantas bikes da aula podem ser reservadas (não arquivadas, não indisponíveis).
create or replace function app_private.bookable_bikes(p_session uuid) returns integer
language sql stable set search_path = '' as $$
  select count(*)::integer from app_private.session_bikes sb join app_private.bikes b on b.id = sb.bike_id
  where sb.session_id = p_session and b.archived_at is null and not b.unavailable
$$;

-- 1b. Aula futura publicada: capacidade <= max(bikes reserváveis, reservas confirmadas).
create or replace function app_private.check_bookable_capacity() returns trigger
language plpgsql set search_path = '' as $$
declare c app_private.class_sessions; booked integer;
begin
  select * into c from app_private.class_sessions where id = new.id;
  if not found or c.status <> 'published' or c.starts_at <= now() then return null; end if;
  select count(*) into booked from app_private.reservations where session_id = c.id and status = 'confirmed';
  if c.capacity > greatest(app_private.bookable_bikes(c.id), booked) then
    raise exception using errcode='PT409', message='BIKE_CAPACITY_CONFLICT';
  end if;
  return null;
end $$;
drop trigger if exists studio_check_bookable_capacity on app_private.class_sessions;
create constraint trigger studio_check_bookable_capacity after insert or update on app_private.class_sessions
  deferrable initially deferred for each row execute function app_private.check_bookable_capacity();

-- 1c. Marcar indisponível ajusta as aulas futuras (mesma trava e versão de antes).
create or replace function public.studio_bike_availability(p_id uuid, p_unavailable boolean, p_version bigint, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); b app_private.bikes; s record; adjusted integer := 0; target integer;
begin
  perform app_private.require_expected_actor(p_expected_actor, u);
  if p_id is null or p_unavailable is null or p_version is null then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  perform pg_advisory_xact_lock(70123);
  select * into b from app_private.bikes where id=p_id for update;
  if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
  if b.version <> p_version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
  if b.unavailable is distinct from p_unavailable then
    update app_private.bikes set unavailable=p_unavailable, version=version+1 where id=p_id returning * into b;
    perform app_private.audit(u, case when p_unavailable then 'bike.unavailable' else 'bike.available' end, p_id);
    if p_unavailable then
      for s in select c.id, c.capacity from app_private.class_sessions c join app_private.session_bikes sb on sb.session_id = c.id
          where sb.bike_id = p_id and c.status in ('draft','published') and c.starts_at > now() order by c.id for update of c
      loop
        target := greatest(app_private.bookable_bikes(s.id),
          (select count(*)::integer from app_private.reservations where session_id = s.id and status = 'confirmed'), 1);
        if s.capacity > target then
          update app_private.class_sessions set capacity = target, version = version + 1 where id = s.id;
          perform app_private.audit(u, 'session.capacity.bike_unavailable', s.id, jsonb_build_object('from', s.capacity, 'to', target, 'bikeId', p_id));
          adjusted := adjusted + 1;
        end if;
      end loop;
    end if;
  end if;
  return jsonb_build_object('id',b.id,'label',b.label,'archivedAt',b.archived_at,'unavailable',b.unavailable,'version',b.version,'adjustedClasses',adjusted);
end $$;

-- 2/3. booking_command (202612140001) + SESSION_STARTED para o aluno.
create or replace function app_private.booking_command(p_action text,p_id uuid,p_body jsonb,p_key text,p_actor uuid) returns jsonb
language plpgsql set search_path = '' as $$
declare op app_private.idempotency_operations; req jsonb; st uuid; sid uuid; rid uuid; bid uuid;
  c app_private.class_sessions; r app_private.reservations; reason text; v_outcome text := 'applied'; res jsonb;
  behalf boolean := p_action like 'admin.%'; cancel boolean := p_action in ('cancel','admin.cancel');
begin
  if p_key is null or length(p_key) not between 8 and 128 or p_key !~ '^[A-Za-z0-9_-]+$' then
    raise exception using errcode='PT422',message='IDEMPOTENCY_KEY_REQUIRED'; end if;
  if cancel then perform app_private.keys(p_body,'{}');
  elsif behalf then perform app_private.keys(p_body,array['sessionId','bikeId','studentId'],array['sessionId','studentId']);
  else perform app_private.keys(p_body,array['sessionId','bikeId'],array['sessionId']); end if;
  if behalf and not app_private.is_admin(p_actor) then raise exception using errcode='PT403',message='FORBIDDEN'; end if;
  req:=jsonb_build_object('action',p_action,'id',p_id,'body',p_body);
  insert into app_private.idempotency_operations(actor_id,key,request) values(p_actor,p_key,req) on conflict do nothing;
  select * into op from app_private.idempotency_operations where actor_id=p_actor and key=p_key for update;
  if op.request<>req then raise exception using errcode='PT409',message='IDEMPOTENCY_CONFLICT'; end if;
  if op.outcome is not null then
    return op.result || jsonb_build_object('replayed',true,'currentResource',app_private.reservation_dto(op.resource_id));
  end if;
  if cancel then
    select * into r from app_private.reservations where id=p_id;
    if not found then reason:='NOT_FOUND';
    elsif not behalf and not exists(select 1 from app_private.students where id=r.student_id and user_id=p_actor) then reason:='NOT_FOUND';
    else st:=r.student_id; sid:=r.session_id; rid:=r.id; end if;
  else
    sid:=(p_body->>'sessionId')::uuid; bid:=(p_body->>'bikeId')::uuid;
    if behalf then st:=(p_body->>'studentId')::uuid;
    else select id into st from app_private.students where user_id=p_actor; end if;
  end if;
  if reason is null and behalf and not exists(select 1 from app_private.settings where policies->'adminOnBehalf'->>'mode'='unrestricted') then reason:='ADMIN_ON_BEHALF_UNCONFIGURED_OR_DENIED'; end if;
  if reason is null then
    perform 1 from app_private.students where id=st and (archived_at is null or p_action='admin.cancel') for update;
    if not found then reason:='STUDENT_INACTIVE'; end if;
  end if;
  if reason is null then
    select * into c from app_private.class_sessions where id=sid for update;
    if not found then reason:='NOT_FOUND'; end if;
  end if;
  -- Decision of the Studio (20/12/2026): even with "Sem restrição", a student never books or cancels
  -- by app a class that has already started. The admin still can (e.g. a walk-in without booking).
  if reason is null and not behalf and c.starts_at <= now() and (not cancel or r.status <> 'cancelled') then reason:='SESSION_STARTED'; end if;
  if reason is null then
    if cancel then
      select * into r from app_private.reservations where id=rid for update;
      if r.status<>'cancelled' then reason:=app_private.booking_reason(sid,st,true); end if;
    else reason:=app_private.booking_reason(sid,st,false); end if;
  end if;
  if reason is null and not cancel then
    if c.bike_mode='none' and bid is not null then reason:='BIKE_NOT_ALLOWED';
    elsif c.bike_mode='required' and bid is null then reason:='BIKE_REQUIRED';
    elsif bid is not null and not exists(select 1 from app_private.session_bikes where session_id=sid and bike_id=bid) then reason:='BIKE_NOT_IN_SESSION';
    elsif bid is not null and exists(select 1 from app_private.bikes where id=bid and unavailable) then reason:='BIKE_UNAVAILABLE';
    elsif bid is not null and exists(select 1 from app_private.reservations where session_id=sid and bike_id=bid and status='confirmed') then reason:='BIKE_TAKEN'; end if;
  end if;
  if reason is not null then
    v_outcome:='rejected'; rid:=null;
    res:=jsonb_build_object('outcome',v_outcome,'error',jsonb_build_object('code',reason),'reference',null);
  else
    if cancel then
      if r.status<>'cancelled' then
        update app_private.reservations set status='cancelled',cancelled_at=now(),cancelled_by=p_actor,version=version+1 where id=rid;
        perform app_private.audit(p_actor,'reservation.cancel',rid);
      end if;
    else
      insert into app_private.reservations(session_id,student_id,bike_id,status) values(sid,st,bid,'confirmed') returning id into rid;
      perform app_private.audit(p_actor,'reservation.create',rid,jsonb_build_object('sessionId',sid,'studentId',st));
    end if;
    res:=jsonb_build_object('outcome','applied','reference',jsonb_build_object('reservationId',rid,'sessionId',sid),'resource',app_private.reservation_dto(rid));
  end if;
  update app_private.idempotency_operations set outcome=v_outcome,result=res,resource_id=rid where actor_id=p_actor and key=p_key;
  return res || jsonb_build_object('replayed',false,'currentResource',app_private.reservation_dto(rid));
end $$;

-- 4. studio_asaas (202612150001) + paid_twice correto, pedido recusado pago libera o plano, links.stale/links.closed.
create or replace function public.studio_asaas(p_action text, p_body jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay app_private.plan_payments; evt text; evt_id text; ap jsonb; link text; ext text; ap_id text; billing text;
  start_at timestamptz; v_outcome text; new_method text;
begin
  if p_action = 'checkout.attach' then
    perform app_private.keys(p_body, array['paymentId','linkId','url','method'], array['paymentId','linkId','url','method']);
    select * into pay from app_private.plan_payments where id = (p_body->>'paymentId')::uuid for update;
    if not found then raise exception using errcode='PT404', message='NOT_FOUND'; end if;
    if pay.status <> 'pending' then raise exception using errcode='PT409', message='PAYMENT_NOT_PENDING'; end if;
    insert into app_private.asaas_links(link_id, plan_payment_id, method, url)
      values (p_body->>'linkId', pay.id, p_body->>'method', p_body->>'url');
    return app_private.payment_dto(pay.id);

  elsif p_action = 'event' then
    evt_id := p_body->>'id'; evt := p_body->>'event'; ap := p_body->'payment';
    if evt_id is null or evt is null or length(evt_id) > 100 or length(evt) > 80 then
      raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    ap_id := left(ap->>'id', 100); link := ap->>'paymentLink'; ext := ap->>'externalReference'; billing := ap->>'billingType';
    insert into app_private.asaas_events(id, event, asaas_payment_id) values (evt_id, evt, ap_id) on conflict (id) do nothing;
    if not found then return jsonb_build_object('outcome', 'duplicate'); end if;

    -- Pelo link (qualquer link já aberto para o pedido); se faltar, pela referência do pedido.
    select p.* into pay from app_private.asaas_links l join app_private.plan_payments p on p.id = l.plan_payment_id where l.link_id = link;
    if not found and ext is not null then
      select p.* into pay from app_private.plan_payments p
      where p.reference = ext and exists (select 1 from app_private.asaas_links l where l.plan_payment_id = p.id);
    end if;
    if not found then
      update app_private.asaas_events set outcome='unknown_payment' where id=evt_id;
      return jsonb_build_object('outcome', 'unknown_payment');
    end if;
    update app_private.asaas_events set plan_payment_id=pay.id where id=evt_id;

    if evt in ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED') then
      -- Mesma ordem de travas da confirmação do admin: aluno, depois pagamento.
      perform 1 from app_private.students where id = pay.student_id for update;
      select * into pay from app_private.plan_payments where id = pay.id for update;
      new_method := case when billing = 'BOLETO' then 'boleto' when billing in ('CREDIT_CARD','DEBIT_CARD') then 'card' when billing = 'PIX' then 'pix' else 'card' end;
      if pay.status = 'paid' then
        -- Same Asaas payment (redelivery or RECEIVED after CONFIRMED) or another installment of it: fine.
        -- Anything else is money received twice for one order (e.g. Pix confirmed by the admin + boleto).
        v_outcome := case when pay.provider_payment_id = ap_id
          or (coalesce(ap->>'installment', '') <> '' and pay.provider_payment_id is not null) then 'already_paid' else 'paid_twice' end;
      -- Paid on Asaas: the money is in, so the plan is freed even if the order had been replaced or rejected.
      -- Not for an anonymized student (left for review).
      elsif pay.status in ('pending', 'cancelled', 'rejected')
          and not exists (select 1 from app_private.students where id = pay.student_id and anonymized_at is not null) then
        -- Pago no Asaas: o dinheiro entrou, então libera mesmo se o pedido tinha sido trocado.
        start_at := case when pay.kind='period' then greatest(now(), coalesce(app_private.plan_valid_until(pay.student_id), now())) else now() end;
        update app_private.plan_payments set status='paid', method=new_method, provider_payment_id=ap_id,
          starts_at=start_at, expires_at=start_at+make_interval(days=>pay.duration_days),
          decided_by=null, decided_at=now(), version=version+1 where id = pay.id;
        perform app_private.audit(null, 'payment.asaas.paid', pay.id, jsonb_build_object('studentId', pay.student_id, 'amountCents', pay.amount_cents, 'event', evt));
        v_outcome := 'paid';
      else
        v_outcome := 'not_pending';
      end if;
    elsif evt in ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED','PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE','PAYMENT_AWAITING_CHARGEBACK_REVERSAL') then
      perform app_private.audit(null, 'payment.asaas.review', pay.id, jsonb_build_object('event', evt));
      v_outcome := 'needs_review';
    else
      v_outcome := 'ignored';
    end if;
    update app_private.asaas_events set outcome=v_outcome where id=evt_id;
    -- linkIds: o servidor desativa todos os links do pedido depois de pago.
    return jsonb_build_object('outcome', v_outcome, 'paymentId', pay.id, 'studentId', pay.student_id,
      'linkIds', (select coalesce(jsonb_agg(link_id order by created_at), '[]') from app_private.asaas_links where plan_payment_id = pay.id));
  elsif p_action = 'links.stale' then
    -- Links of orders that are no longer pending and were not closed yet (the server deactivates them).
    return jsonb_build_object('linkIds', (select coalesce(jsonb_agg(x.link_id order by x.created_at), '[]') from (
      select l.link_id, l.created_at from app_private.asaas_links l join app_private.plan_payments p on p.id = l.plan_payment_id
      where l.closed_at is null and p.status <> 'pending' order by l.created_at limit 50) x));
  elsif p_action = 'links.closed' then
    perform app_private.keys(p_body, array['linkIds'], array['linkIds']);
    if jsonb_typeof(p_body->'linkIds') <> 'array' then raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    update app_private.asaas_links set closed_at = now() where closed_at is null and link_id in (select jsonb_array_elements_text(p_body->'linkIds'));
    return jsonb_build_object('ok', true);
  end if;
  raise exception using errcode='PT404', message='NOT_FOUND';
end $$;

-- 4. Links do Asaas: quando um pedido sai de "pendente", o servidor desativa os links dele.
alter table app_private.asaas_links add column if not exists closed_at timestamptz;

-- 5. Desfazer um mensal puxa para trás os mensais pagos encadeados depois dele
--    (só para trás, nunca empurra para frente; nunca antes da data em que foi pago).
create or replace function app_private.rechain_after_void() returns trigger
language plpgsql set search_path = '' as $$
declare cur timestamptz := old.starts_at; p record; s timestamptz;
begin
  if old.status = 'paid' and new.status = 'voided' and old.kind = 'period' and old.starts_at is not null then
    for p in select id, decided_at, duration_days, starts_at, expires_at from app_private.plan_payments
        where student_id = old.student_id and status = 'paid' and kind = 'period' and id <> old.id
          and starts_at >= old.expires_at - interval '1 minute'
        order by starts_at, id for update
    loop
      s := greatest(cur, coalesce(p.decided_at, cur));
      if s < p.starts_at then
        update app_private.plan_payments set starts_at = s, expires_at = s + make_interval(days => p.duration_days), version = version + 1 where id = p.id;
        cur := s + make_interval(days => p.duration_days);
      else
        cur := p.expires_at;
      end if;
    end loop;
  end if;
  return null;
end $$;
drop trigger if exists studio_rechain_after_void on app_private.plan_payments;
create trigger studio_rechain_after_void after update of status on app_private.plan_payments
  for each row when (old.status = 'paid' and new.status = 'voided') execute function app_private.rechain_after_void();

-- 6. Anonimizar o aluno cancela os pedidos pendentes (e os links passam a "stale").
create or replace function app_private.cancel_pending_on_anonymize() returns trigger
language plpgsql set search_path = '' as $$
begin
  update app_private.plan_payments set status = 'cancelled', version = version + 1 where student_id = new.id and status = 'pending';
  return null;
end $$;
drop trigger if exists studio_cancel_pending_on_anonymize on app_private.students;
create trigger studio_cancel_pending_on_anonymize after update of anonymized_at on app_private.students
  for each row when (old.anonymized_at is null and new.anonymized_at is not null) execute function app_private.cancel_pending_on_anonymize();

-- 7. "Concluída" só a partir de publicada e depois do início da aula.
create or replace function app_private.guard_session_completed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed' and (old.status <> 'published' or new.starts_at > now()) then
    raise exception using errcode='PT409', message='INVALID_TRANSITION';
  end if;
  return new;
end $$;
drop trigger if exists studio_guard_session_completed on app_private.class_sessions;
create trigger studio_guard_session_completed before update of status on app_private.class_sessions
  for each row execute function app_private.guard_session_completed();

-- 8. Presença ("Veio"/"Faltou") só a partir do início da aula (decisão do Studio, 20/12/2026).
create or replace function app_private.guard_attendance_started() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from app_private.reservations r join app_private.class_sessions c on c.id = r.session_id
      where r.id = new.reservation_id and c.starts_at > now()) then
    raise exception using errcode='PT409', message='ATTENDANCE_TOO_EARLY';
  end if;
  return new;
end $$;
drop trigger if exists studio_guard_attendance_started on app_private.attendance;
create trigger studio_guard_attendance_started before insert or update on app_private.attendance
  for each row execute function app_private.guard_attendance_started();

revoke all on function app_private.guard_attendance_started() from public, anon, authenticated, service_role;
revoke all on function app_private.bookable_bikes(uuid), app_private.check_bookable_capacity(), app_private.rechain_after_void(),
  app_private.cancel_pending_on_anonymize(), app_private.guard_session_completed(), app_private.booking_command(text,uuid,jsonb,text,uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.studio_bike_availability(uuid,boolean,bigint,uuid), public.studio_asaas(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_bike_availability(uuid,boolean,bigint,uuid) to authenticated;
grant execute on function public.studio_asaas(text,jsonb) to service_role;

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
