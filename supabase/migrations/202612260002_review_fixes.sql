-- Correções da revisão geral de 26/12/2026 (testes em tests/integration/review-fixes.test.ts).
--
--  1. Pix: quem já recebeu o Pix manual de um pedido continua vendo só ele (plan_payments.manual_pix),
--     para não pagar duas vezes quando o Pix automático volta. A compra não depende mais da chave
--     manual no banco: quem confere se há como pagar é o servidor (Pix automático ou manual).
--  2. O último dia do plano vale o dia inteiro (até 23:59:59 em São Paulo), nos planos novos e nos atuais.
--  3. Desfazer um pagamento só adianta mensais que ainda não começaram: nunca encurta o plano em uso.
--  4. Cancelar a reserva de uma bike indisponível não vira "vaga": a capacidade baixa e ninguém é avisado.
--  5. Aula com horário trocado manda o lembrete de novo, com o horário certo.
--  6. Pagamentos do Asaas para revisar (em dobro, valor menor, estorno...) aparecem para o admin.
--  7. "Apagar os dados": pode ser concluído se o acesso falhou, e limpa de novo um cadastro reaberto.
--  8. Convite enviado para o e-mail errado pode ser cancelado.
--  9. Um administrador não arquiva outro.
-- 10. Repete a correção de 202612260001 (salvar aula no PostgreSQL 17): basta rodar este arquivo.
--
-- Uma transação; seguro rodar de novo. Pode ser aplicada antes ou depois do deploy.
begin;

-- 10.
alter function app_private.check_bookable_capacity() security definer;
revoke all on function app_private.check_bookable_capacity() from public, anon, authenticated, service_role;

-- 1. Pedidos em aberto sem código automático já podem ter mostrado o Pix manual (só na primeira vez).
do $manual$
begin
  if not exists (select 1 from pg_attribute where attrelid = 'app_private.plan_payments'::regclass and attname = 'manual_pix' and not attisdropped) then
    alter table app_private.plan_payments add column manual_pix boolean not null default false;
    update app_private.plan_payments p set manual_pix = true where p.status = 'pending'
      and not exists (select 1 from app_private.asaas_links l where l.plan_payment_id = p.id and l.method = 'pix');
  end if;
end $manual$;

-- payment_dto (202612250001), só muda: manualPix.
create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name, 'kind', p.kind,
    'classCredits', p.class_credits, 'creditsLeft', case when p.kind = 'credits' and p.status = 'paid' then app_private.credits_left(p.id) end,
    'bookUntilPreviousDay', p.book_until_previous_day, 'amountCents', p.amount_cents, 'listPriceCents', p.list_price_cents,
    'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version,
    'method', p.method, 'note', p.note, 'voidedAt', p.voided_at, 'voidReason', p.void_reason, 'manualPix', p.manual_pix,
    'checkoutLinks', case when p.status = 'pending' then (select jsonb_object_agg(l.method, coalesce(l.url, l.payload)) from (
      select distinct on (method) method, url, payload from app_private.asaas_links where plan_payment_id = p.id order by method, created_at desc) l) end)
  from app_private.plan_payments p where p.id = p_id
$$;

-- studio_billing (202612110001), só muda: me.checkout sem PIX_UNCONFIGURED e me.payment.manual.
create or replace function public.studio_billing(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st uuid; pl app_private.plans; pay app_private.plan_payments; bs app_private.billing_settings;
  ref text; start_at timestamptz; lim integer; offst integer; result jsonb; filter text; price integer;
  plan_keys text[] := array['name','description','kind','classCredits','priceCents','promoPriceCents','promoEndsAt','durationDays','bookUntilPreviousDay','active','sortOrder'];
begin
  select id into st from app_private.students where user_id=u;
  if p_action like 'admin.%' then perform app_private.admin_actor(); end if;
  -- Every write binds the request to the actor that opened the form.
  if p_action in ('me.checkout','me.payment.cancel','me.payment.manual','admin.billing.update','admin.plans.create','admin.plans.update','admin.payments.confirm','admin.payments.reject') then
    perform app_private.require_expected_actor(p_expected_actor,u);
  end if;

  if p_action='me.read' then
    if st is null then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    return jsonb_build_object(
      'requirePlan',(select require_plan from app_private.billing_settings where singleton),
      'pix',app_private.pix_dto(),
      'membership',app_private.membership_dto(st),
      'plans',(select coalesce(jsonb_agg(app_private.plan_dto(id) order by sort_order,name,id),'[]') from app_private.plans where active and price_cents is not null),
      'payments',(select coalesce(jsonb_agg(dto order by created_at desc),'[]') from (
        select app_private.payment_dto(id) dto, created_at from app_private.plan_payments where student_id=st order by created_at desc,id limit 12) q));

  elsif p_action='me.checkout' then
    perform app_private.keys(p_body,array['planId'],array['planId']);
    if st is null then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    -- Serialize checkouts of the same student.
    perform 1 from app_private.students where id=st and archived_at is null for update;
    if not found then raise exception using errcode='PT403',message='ACCOUNT_DISABLED'; end if;
    select * into pl from app_private.plans where id=(p_body->>'planId')::uuid and active and price_cents is not null;
    if not found then raise exception using errcode='PT409',message='PLAN_UNAVAILABLE'; end if;
    price := app_private.plan_price(pl);
    select * into pay from app_private.plan_payments where student_id=st and status='pending' for update;
    if found then
      if pay.plan_id=pl.id and pay.amount_cents=price and pay.duration_days=pl.duration_days and pay.class_credits is not distinct from pl.class_credits then
        return app_private.payment_dto(pay.id); -- Same request again: keep the same Pix reference.
      end if;
      update app_private.plan_payments set status='cancelled',decided_by=u,decided_at=now(),version=version+1 where id=pay.id;
      perform app_private.audit(u,'payment.cancel',pay.id,jsonb_build_object('reason','replaced'));
    end if;
    ref := 'SBM' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,12));
    insert into app_private.plan_payments(student_id,plan_id,plan_name,kind,class_credits,book_until_previous_day,amount_cents,list_price_cents,duration_days,reference)
    values(st,pl.id,pl.name,pl.kind,pl.class_credits,pl.book_until_previous_day,price,pl.price_cents,pl.duration_days,ref) returning * into pay;
    perform app_private.audit(u,'payment.create',pay.id,jsonb_build_object('planId',pl.id,'amountCents',price));
    return app_private.payment_dto(pay.id);

  elsif p_action='me.payment.cancel' then
    perform app_private.keys(p_body,'{}');
    update app_private.plan_payments set status='cancelled',decided_by=u,decided_at=now(),version=version+1
    where id=p_id and student_id=st and status='pending' returning * into pay;
    if not found then raise exception using errcode='PT409',message='PAYMENT_NOT_PENDING'; end if;
    perform app_private.audit(u,'payment.cancel',pay.id);
    return app_private.payment_dto(pay.id);

  elsif p_action='me.payment.manual' then
    -- The student was shown the manual Pix of this order: from now on it is the only Pix code shown.
    perform app_private.keys(p_body,'{}');
    update app_private.plan_payments set manual_pix=true where id=p_id and student_id=st and status='pending' returning * into pay;
    if not found then raise exception using errcode='PT409',message='PAYMENT_NOT_PENDING'; end if;
    return app_private.payment_dto(pay.id);

  elsif p_action='admin.read' then
    select * into bs from app_private.billing_settings where singleton;
    return jsonb_build_object(
      'billing',jsonb_build_object('pixKey',bs.pix_key,'pixName',bs.pix_name,'pixCity',bs.pix_city,'requirePlan',bs.require_plan,'version',bs.version),
      'plans',(select coalesce(jsonb_agg(app_private.plan_dto(id) order by sort_order,name,id),'[]') from app_private.plans));

  elsif p_action='admin.billing.update' then
    perform app_private.keys(p_body,array['pixKey','pixName','pixCity','requirePlan'],array['pixKey','pixName','pixCity','requirePlan']);
    if jsonb_typeof(p_body->'requirePlan')<>'boolean'
      or exists(select 1 from unnest(array['pixKey','pixName','pixCity']) k where jsonb_typeof(p_body->k) not in ('string','null')) then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    update app_private.billing_settings set pix_key=nullif(btrim(p_body->>'pixKey'),''),pix_name=nullif(btrim(p_body->>'pixName'),''),
      pix_city=nullif(btrim(p_body->>'pixCity'),''),require_plan=(p_body->>'requirePlan')::boolean,version=version+1
    where singleton and version=p_version;
    if not found then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
    perform app_private.audit(u,p_action,null,jsonb_build_object('requirePlan',p_body->'requirePlan','pixConfigured',p_body->>'pixKey' is not null));
    return public.studio_billing('admin.read');

  elsif p_action in ('admin.plans.create','admin.plans.update') then
    perform app_private.keys(p_body,plan_keys,case when p_action='admin.plans.create' then array['name','durationDays'] else '{}'::text[] end);
    perform app_private.validate_plan_body(p_body);
    if p_action='admin.plans.create' then
      insert into app_private.plans(name,description,kind,class_credits,price_cents,promo_price_cents,promo_ends_at,duration_days,book_until_previous_day,active,sort_order)
      values(btrim(p_body->>'name'),nullif(btrim(p_body->>'description'),''),coalesce(p_body->>'kind','period'),(p_body->>'classCredits')::integer,
        (p_body->>'priceCents')::integer,(p_body->>'promoPriceCents')::integer,(p_body->>'promoEndsAt')::timestamptz,(p_body->>'durationDays')::integer,
        coalesce((p_body->>'bookUntilPreviousDay')::boolean,false),coalesce((p_body->>'active')::boolean,false),coalesce((p_body->>'sortOrder')::integer,0)) returning * into pl;
    else
      update app_private.plans set
        name=case when p_body?'name' then btrim(p_body->>'name') else name end,
        description=case when p_body?'description' then nullif(btrim(p_body->>'description'),'') else description end,
        kind=case when p_body?'kind' then p_body->>'kind' else kind end,
        class_credits=case when p_body?'classCredits' then (p_body->>'classCredits')::integer else class_credits end,
        price_cents=case when p_body?'priceCents' then (p_body->>'priceCents')::integer else price_cents end,
        promo_price_cents=case when p_body?'promoPriceCents' then (p_body->>'promoPriceCents')::integer else promo_price_cents end,
        promo_ends_at=case when p_body?'promoEndsAt' then (p_body->>'promoEndsAt')::timestamptz else promo_ends_at end,
        duration_days=case when p_body?'durationDays' then (p_body->>'durationDays')::integer else duration_days end,
        book_until_previous_day=case when p_body?'bookUntilPreviousDay' then (p_body->>'bookUntilPreviousDay')::boolean else book_until_previous_day end,
        active=case when p_body?'active' then (p_body->>'active')::boolean else active end,
        sort_order=case when p_body?'sortOrder' then (p_body->>'sortOrder')::integer else sort_order end,
        version=version+1
      where id=p_id and version=p_version returning * into pl;
      if not found then
        if exists(select 1 from app_private.plans where id=p_id) then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
        raise exception using errcode='PT404',message='NOT_FOUND';
      end if;
    end if;
    perform app_private.audit(u,p_action,pl.id,p_body);
    return app_private.plan_dto(pl.id);

  elsif p_action='admin.payments' then
    lim := coalesce((p_body->>'limit')::integer,30); offst := coalesce((p_body->>'offset')::integer,0); filter := p_body->>'status';
    if lim not between 1 and 100 or offst not between 0 and 100000 or (filter is not null and filter not in ('pending','paid','rejected','cancelled','voided')) then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
      select app_private.payment_dto(p.id) || jsonb_build_object('studentName',s.full_name) dto
      from app_private.plan_payments p join app_private.students s on s.id=p.student_id
      where filter is null or p.status=filter
      order by (p.status='pending') desc, p.created_at desc, p.id limit lim offset offst) q;
    return result;

  elsif p_action='admin.memberships' then
    return (select coalesce(jsonb_agg(jsonb_build_object('studentId',s.id,'fullName',s.full_name,'archivedAt',s.archived_at)
      || jsonb_build_object('membership',app_private.membership_dto(s.id)) order by s.full_name,s.id),'[]')
      from app_private.students s);

  elsif p_action in ('admin.payments.confirm','admin.payments.reject') then
    perform app_private.keys(p_body,'{}');
    select student_id into st from app_private.plan_payments where id=p_id;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    -- Student lock first (same order as checkout and booking), then the payment row.
    perform 1 from app_private.students where id=st for update;
    select * into pay from app_private.plan_payments where id=p_id for update;
    if pay.status<>'pending' then raise exception using errcode='PT409',message='PAYMENT_NOT_PENDING'; end if;
    if p_version is distinct from pay.version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
    if p_action='admin.payments.confirm' then
      -- Paying an unlimited plan early extends it; class packs start now.
      start_at := case when pay.kind='period' then greatest(now(), coalesce(app_private.plan_valid_until(st), now())) else now() end;
      update app_private.plan_payments set status='paid',starts_at=start_at,expires_at=start_at+make_interval(days=>pay.duration_days),
        decided_by=u,decided_at=now(),version=version+1 where id=p_id;
    else
      update app_private.plan_payments set status='rejected',decided_by=u,decided_at=now(),version=version+1 where id=p_id;
    end if;
    perform app_private.audit(u,p_action,p_id,jsonb_build_object('studentId',st,'amountCents',pay.amount_cents));
    return app_private.payment_dto(p_id) || jsonb_build_object('membership',app_private.membership_dto(st));
  end if;
  raise exception using errcode='PT404',message='NOT_FOUND';
end $$;

-- 2. Fim do plano: último segundo do último dia, em São Paulo. A data mostrada é a mesma de antes.
create or replace function app_private.plan_end(p_start timestamptz, p_days integer) returns timestamptz
language sql stable set search_path = '' as $$
  select (((p_start at time zone 'America/Sao_Paulo')::date + p_days + 1)::timestamp at time zone 'America/Sao_Paulo') - interval '1 second'
$$;
-- Um só lugar para as três formas de pagar (admin confirma, admin lança, Asaas): todas gravam início + dias.
create or replace function app_private.plan_full_last_day() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status = 'paid' and (tg_op = 'INSERT' or old.status <> 'paid')
      and new.expires_at = new.starts_at + make_interval(days => new.duration_days) then
    new.expires_at := app_private.plan_end(new.starts_at, new.duration_days);
  end if;
  return new;
end $$;
drop trigger if exists studio_plan_full_last_day on app_private.plan_payments;
create trigger studio_plan_full_last_day before insert or update of status on app_private.plan_payments
  for each row execute function app_private.plan_full_last_day();
-- Planos pagos que vencem hoje ou depois: mesma data, até o fim do dia.
update app_private.plan_payments set expires_at = app_private.plan_end(expires_at, 0), version = version + 1
where status = 'paid' and expires_at < app_private.plan_end(expires_at, 0)
  and (expires_at at time zone 'America/Sao_Paulo')::date >= (now() at time zone 'America/Sao_Paulo')::date;

-- 3. rechain_after_void (202612200001): só mensais que ainda não começaram, e nunca para antes de agora.
create or replace function app_private.rechain_after_void() returns trigger
language plpgsql set search_path = '' as $$
declare cur timestamptz := greatest(old.starts_at, now()); p record; s timestamptz; e timestamptz;
begin
  if old.status = 'paid' and new.status = 'voided' and old.kind = 'period' and old.starts_at is not null then
    for p in select id, decided_at, duration_days, starts_at, expires_at from app_private.plan_payments
        where student_id = old.student_id and status = 'paid' and kind = 'period' and id <> old.id and starts_at > now()
          -- Same local day: plans chained before the full last day start at the old hour of that day.
          and (starts_at at time zone 'America/Sao_Paulo')::date >= (old.expires_at at time zone 'America/Sao_Paulo')::date
        order by starts_at, id for update
    loop
      -- Never before the end of another plan that is still valid.
      s := greatest(cur, coalesce(p.decided_at, cur), coalesce((select max(q.expires_at) from app_private.plan_payments q
        where q.student_id = old.student_id and q.status = 'paid' and q.kind = 'period' and q.id not in (old.id, p.id) and q.starts_at < p.starts_at), cur));
      if s < p.starts_at then
        e := app_private.plan_end(s, p.duration_days);
        update app_private.plan_payments set starts_at = s, expires_at = e, version = version + 1 where id = p.id;
        cur := e;
      else
        cur := p.expires_at;
      end if;
    end loop;
  end if;
  return null;
end $$;

-- membership_dto (202611290001), só muda: creditsUsedUp (pacote ainda no prazo, mas sem aulas).
create or replace function app_private.membership_dto(p_student uuid) returns jsonb
language sql stable set search_path = '' as $$
  with period as (
    select app_private.plan_valid_until(p_student) until
  ), packs as (
    select expires_at, app_private.credits_left(id) left_count from app_private.plan_payments
    where student_id = p_student and status = 'paid' and kind = 'credits' and expires_at > now()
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
    'creditsUsedUp', exists(select 1 from packs where left_count <= 0),
    'pending', (select app_private.payment_dto(id) from app_private.plan_payments where student_id = p_student and status = 'pending'))
  from period, credit
$$;

-- 4. Bike indisponível e lista de espera.
create or replace function app_private.has_unavailable_bike(p_session uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists(select 1 from app_private.session_bikes sb join app_private.bikes b on b.id = sb.bike_id where sb.session_id = p_session and b.unavailable)
$$;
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
    returning w.id, w.student_id
  )
  insert into app_private.notification_outbox(kind,student_id,user_id,session_id,waitlist_id)
  select 'waitlist_spot',t.student_id,st.user_id,s.id,t.id
  from targets t join app_private.students st on st.id=t.student_id and st.archived_at is null
  on conflict (waitlist_id, created_at) where kind='waitlist_spot' do nothing;
  get diagnostics n = row_count;
  return n;
end $$;
create or replace function app_private.waitlist_on_reservation() returns trigger
language plpgsql set search_path = '' as $$
declare cap integer; n integer; target integer;
begin
  if tg_op = 'INSERT' then
    if new.status = 'confirmed' then
      update app_private.waitlist set left_at=now() where session_id=new.session_id and student_id=new.student_id and left_at is null;
    end if;
  elsif old.status = 'confirmed' and new.status = 'cancelled' then
    select capacity into cap from app_private.class_sessions where id=new.session_id;
    select count(*) into n from app_private.reservations where session_id=new.session_id and status='confirmed';
    -- The class kept a spot only because this unavailable bike was already booked: the spot goes away with the booking.
    if app_private.has_unavailable_bike(new.session_id) then
      target := greatest(app_private.bookable_bikes(new.session_id), n);
      if target >= 1 and target < cap then
        update app_private.class_sessions set capacity=target, version=version+1
        where id=new.session_id and status in ('draft','published') and starts_at > now();
        if found then perform app_private.audit(new.cancelled_by, 'session.capacity.bike_unavailable', new.session_id, jsonb_build_object('from', cap, 'to', target)); end if;
      end if;
    end if;
    perform app_private.waitlist_notify(new.session_id, n + 1 >= cap);
  end if;
  return new;
end $$;

-- 5. Horário trocado: o lembrete antigo sai e o próximo ciclo cria outro, 2 horas antes do horário novo.
create or replace function app_private.reminder_on_reschedule() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.starts_at > now() then
    delete from app_private.notification_outbox where kind = 'class_reminder' and session_id = new.id;
  end if;
  return null;
end $$;
drop trigger if exists studio_reminder_on_reschedule on app_private.class_sessions;
create trigger studio_reminder_on_reschedule after update of starts_at on app_private.class_sessions
  for each row when (old.starts_at is distinct from new.starts_at) execute function app_private.reminder_on_reschedule();

-- 6. Eventos do Asaas que pedem uma decisão do admin.
alter table app_private.asaas_events add column if not exists value_cents bigint;
alter table app_private.asaas_events add column if not exists reviewed_at timestamptz;
alter table app_private.asaas_events add column if not exists reviewed_by uuid references app_private.profiles(id);

-- studio_asaas (202612250001), só muda: guarda o valor recebido no evento.
create or replace function public.studio_asaas(p_action text, p_body jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay app_private.plan_payments; evt text; evt_id text; ap jsonb; link text; ext text; ap_id text; billing text;
  start_at timestamptz; v_outcome text; new_method text; paid_cents bigint;
begin
  if p_action = 'checkout.attach' then
    perform app_private.keys(p_body, array['paymentId','linkId','url','payload','method'], array['paymentId','linkId','method']);
    select * into pay from app_private.plan_payments where id = (p_body->>'paymentId')::uuid for update;
    if not found then raise exception using errcode='PT404', message='NOT_FOUND'; end if;
    if pay.status <> 'pending' then raise exception using errcode='PT409', message='PAYMENT_NOT_PENDING'; end if;
    insert into app_private.asaas_links(link_id, plan_payment_id, method, url, payload)
      values (p_body->>'linkId', pay.id, p_body->>'method', p_body->>'url', p_body->>'payload');
    return app_private.payment_dto(pay.id);

  elsif p_action = 'event' then
    evt_id := p_body->>'id'; evt := p_body->>'event'; ap := p_body->'payment';
    if evt_id is null or evt is null or length(evt_id) > 100 or length(evt) > 80 then
      raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    ap_id := left(ap->>'id', 100); link := coalesce(ap->>'paymentLink', ap->>'pixQrCodeId'); ext := ap->>'externalReference'; billing := ap->>'billingType';
    paid_cents := case when jsonb_typeof(ap->'value') = 'number' then round((ap->>'value')::numeric * 100) end;
    insert into app_private.asaas_events(id, event, asaas_payment_id, value_cents) values (evt_id, evt, ap_id, paid_cents) on conflict (id) do nothing;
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
      -- O código Pix copiado pode ser alterado por quem paga: valor menor (ou ausente) nunca libera; fica para o admin revisar.
      elsif billing = 'PIX' and (paid_cents is null or paid_cents < pay.amount_cents) then
        perform app_private.audit(null, 'payment.asaas.review', pay.id, jsonb_build_object('event', evt, 'reason', 'amount_mismatch', 'paidCents', paid_cents, 'amountCents', pay.amount_cents));
        v_outcome := 'amount_mismatch';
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
    -- linkIds: links de boleto/cartão; pixIds: códigos Pix (apagados por outro endereço no Asaas).
    return (select jsonb_build_object(
        'linkIds', coalesce(jsonb_agg(x.link_id order by x.created_at) filter (where x.method <> 'pix'), '[]'),
        'pixIds', coalesce(jsonb_agg(x.link_id order by x.created_at) filter (where x.method = 'pix'), '[]')) from (
      select l.link_id, l.method, l.created_at from app_private.asaas_links l join app_private.plan_payments p on p.id = l.plan_payment_id
      where l.closed_at is null and p.status <> 'pending' order by l.created_at limit 50) x);
  elsif p_action = 'links.closed' then
    perform app_private.keys(p_body, array['linkIds'], array['linkIds']);
    if jsonb_typeof(p_body->'linkIds') <> 'array' then raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    update app_private.asaas_links set closed_at = now() where closed_at is null and link_id in (select jsonb_array_elements_text(p_body->'linkIds'));
    return jsonb_build_object('ok', true);
  end if;
  raise exception using errcode='PT404', message='NOT_FOUND';
end $$;

create or replace function public.studio_payment_reviews(p_action text, p_event text default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); ev app_private.asaas_events;
begin
  if p_action = 'list' then
    -- One line per Asaas payment and problem. A refund of a payment already undone needs nothing else.
    return jsonb_build_object('items', (select coalesce(jsonb_agg(to_jsonb(x) order by x."receivedAt" desc, x.id), '[]') from (
      select distinct on (e.plan_payment_id, coalesce(e.asaas_payment_id, e.id), e.outcome)
        e.id, e.outcome, e.event, e.value_cents "paidCents", p.amount_cents "amountCents", p.reference, p.status "paymentStatus",
        p.plan_name "planName", s.id "studentId", s.full_name "studentName", e.received_at "receivedAt"
      from app_private.asaas_events e join app_private.plan_payments p on p.id = e.plan_payment_id join app_private.students s on s.id = p.student_id
      where e.reviewed_at is null and e.outcome in ('paid_twice', 'amount_mismatch', 'not_pending', 'needs_review')
        and not (e.outcome = 'needs_review' and p.status = 'voided')
      order by e.plan_payment_id, coalesce(e.asaas_payment_id, e.id), e.outcome, e.received_at desc limit 100) x));
  elsif p_action = 'resolve' then
    perform app_private.require_expected_actor(p_expected_actor, u);
    select * into ev from app_private.asaas_events where id = p_event and plan_payment_id is not null;
    if not found then raise exception using errcode='PT404', message='NOT_FOUND'; end if;
    update app_private.asaas_events e set reviewed_at = now(), reviewed_by = u
    where e.reviewed_at is null and e.plan_payment_id = ev.plan_payment_id and e.outcome = ev.outcome
      and coalesce(e.asaas_payment_id, e.id) = coalesce(ev.asaas_payment_id, ev.id);
    if found then perform app_private.audit(u, 'admin.payments.reviewed', ev.plan_payment_id, jsonb_build_object('eventId', ev.id, 'outcome', ev.outcome)); end if;
    return jsonb_build_object('resolved', true);
  end if;
  raise exception using errcode='PT404', message='NOT_FOUND';
end $$;

-- 7. studio_privacy (202612110001), só muda: limpa de novo um cadastro reaberto.
create or replace function public.studio_privacy(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null,
  p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); s app_private.students; account uuid;
begin
  if p_action in ('me.terms.accept','admin.students.anonymize') then perform app_private.require_expected_actor(p_expected_actor,u); end if;

  if p_action='me.terms' then
    return (select jsonb_build_object('termsVersion',terms_version,'termsAcceptedAt',terms_accepted_at) from app_private.profiles where id=u);

  elsif p_action='me.terms.accept' then
    perform app_private.keys(p_body,array['termsVersion'],array['termsVersion']);
    if jsonb_typeof(p_body->'termsVersion')<>'string' or p_body->>'termsVersion' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- Accepting the same version again keeps the first acceptance time.
    update app_private.profiles set terms_version=p_body->>'termsVersion',terms_accepted_at=now(),updated_at=now()
    where id=u and terms_version is distinct from p_body->>'termsVersion';
    if found then perform app_private.audit(u,'terms.accept',u,jsonb_build_object('termsVersion',p_body->>'termsVersion')); end if;
    return (select jsonb_build_object('termsVersion',terms_version,'termsAcceptedAt',terms_accepted_at) from app_private.profiles where id=u);

  elsif p_action='me.export' then
    -- Only the caller's own data.
    select * into s from app_private.students where user_id=u;
    perform app_private.audit(u,'privacy.export',u);
    return jsonb_build_object(
      'format','studio-meus-dados/1',
      'exportedAt',now(),
      'account',(select jsonb_build_object('userId',p.id,'email',au.email,'fullName',p.full_name,'phone',p.phone,'role',ur.role,
          'createdAt',p.created_at,'termsVersion',p.terms_version,'termsAcceptedAt',p.terms_accepted_at,'emailReminders',p.email_reminders)
        from app_private.profiles p left join auth.users au on au.id=p.id left join app_private.user_roles ur on ur.user_id=p.id where p.id=u),
      'student',case when s.id is null then null else jsonb_build_object('id',s.id,'fullName',s.full_name,'contactEmail',s.contact_email,
          'phone',s.phone,'createdAt',s.created_at,'archivedAt',s.archived_at) end,
      'reservations',(select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'classTitle',c.title,'classStartsAt',c.starts_at,'classEndsAt',c.ends_at,
          'timezone',c.timezone,'classStatus',c.status,'instructorName',i.name,'bikeLabel',b.label,'status',r.status,
          'createdAt',r.created_at,'cancelledAt',r.cancelled_at,'attendance',coalesce(a.status,'unmarked')) order by c.starts_at,r.id),'[]')
        from app_private.reservations r join app_private.class_sessions c on c.id=r.session_id
        join app_private.instructors i on i.id=c.instructor_id
        left join app_private.bikes b on b.id=r.bike_id left join app_private.attendance a on a.reservation_id=r.id
        where s.id is not null and r.student_id=s.id),
      'payments',(select coalesce(jsonb_agg(app_private.payment_dto(p.id) order by p.created_at,p.id),'[]')
        from app_private.plan_payments p where s.id is not null and p.student_id=s.id),
      'pushDevices',(select coalesce(jsonb_agg(jsonb_build_object('userAgent',ps.user_agent,'createdAt',ps.created_at,'lastSuccessAt',ps.last_success_at)
          order by ps.created_at,ps.id),'[]') from app_private.push_subscriptions ps where ps.user_id=u));

  elsif p_action='admin.students.anonymize' then
    perform app_private.admin_actor();
    perform app_private.keys(p_body,array['confirm'],array['confirm']);
    if jsonb_typeof(p_body->'confirm')<>'string' or p_body->>'confirm'<>'ANONIMIZAR' then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    select * into s from app_private.students where id=p_id for update;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    account := coalesce(s.user_id,s.invited_user_id);
    if account=u then raise exception using errcode='PT409',message='CANNOT_ANONYMIZE_SELF'; end if;
    if account is not null and exists(select 1 from app_private.user_roles where user_id=account and role='admin') then
      raise exception using errcode='PT409',message='CANNOT_ANONYMIZE_ADMIN'; end if;
    -- Already clean: only report the accounts again so the BFF can finish the Auth step.
    -- A record restored or edited after being anonymized is cleaned again.
    if s.anonymized_at is null or s.archived_at is null or s.full_name<>'Aluno removido' or s.contact_email is not null or s.phone is not null then
      if p_version is distinct from s.version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
      -- Classes that have not started yet: free the spot. Past reservations stay (records).
      update app_private.reservations set status='cancelled',cancelled_at=now(),cancelled_by=u,version=version+1
      where student_id=s.id and status='confirmed'
        and session_id in (select c.id from app_private.class_sessions c where c.starts_at > now());
      update app_private.students set full_name='Aluno removido',contact_email=null,phone=null,
        archived_at=coalesce(archived_at,now()),anonymized_at=now(),version=version+1,updated_at=now() where id=s.id;
      update app_private.plan_payments set status='cancelled',version=version+1 where student_id=s.id and status='pending';
      if account is not null then
        update app_private.profiles set full_name='Aluno removido',phone=null,active=false,auth_revoked_before=clock_timestamp(),
          version=version+1,updated_at=now() where id=account;
        update app_private.session_guards set revoked_at=coalesce(revoked_at,now()) where user_id=account;
        delete from app_private.push_subscriptions where user_id=account;
      end if;
      update app_private.notification_outbox set done_at=now(),locked_until=null,last_error='anonymized',
        email_state=case when email_state='pending' then 'skipped' else email_state end,
        push_state=case when push_state='pending' then 'skipped' else push_state end
      where student_id=s.id and done_at is null;
      perform app_private.audit(u,'admin.students.anonymize',s.id);
    end if;
    -- Payments and reservations are kept (financial records), now without personal data.
    return jsonb_build_object('anonymized',true,'accounts',to_jsonb(array_remove(array[s.user_id,s.invited_user_id],null)));
  end if;
  raise exception using errcode='PT404',message='NOT_FOUND';
end $$;

-- studio_read (202612140001), só muda: erasurePending na ficha do aluno.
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
    select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('id',b.id,'label',b.label,'unavailable',b.unavailable,
      'available',not b.unavailable and not exists(
      select 1 from app_private.reservations r where r.session_id=p_id and r.bike_id=b.id and r.status='confirmed'))
      order by substring(b.label from '\d+$')::numeric nulls last,b.label,b.id),'[]'),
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
        'archivedAt',archived_at,'invited',invited_user_id is not null,'version',version,
        -- The database part of "apagar os dados" is done but the login still has the person's e-mail: it can be finished.
        'erasurePending',anonymized_at is not null and exists(select 1 from auth.users au
          where au.id in (students.user_id,students.invited_user_id) and au.email is distinct from 'removido-'||au.id||'@example.invalid'))
        into result from app_private.students where id=p_id;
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
      if p_id is not null then select jsonb_build_object('id',id,'label',label,'archivedAt',archived_at,'unavailable',unavailable,'version',version) into result from app_private.bikes where id=p_id;
      else select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'),'limit',lim,'offset',offst) into result from (
        select jsonb_build_object('id',id,'label',label,'archivedAt',archived_at,'unavailable',unavailable,'version',version) dto from app_private.bikes
        order by substring(label from '\d+$')::numeric nulls last,label,id limit lim offset offst) q;
      end if;
    end if;
  elsif p_resource='admin.settings' then
    select jsonb_build_object('policies',policies,'version',version) into result from app_private.settings where singleton;
  else raise exception using errcode='PT404',message='NOT_FOUND';
  end if;
  if result is null then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
  return result;
end $$;

-- 8. studio_auth_bridge (202610300002) + cancel_invitation / unlink_invitation.
create or replace function public.studio_auth_bridge(p_action text,p_body jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid; s uuid; n integer; lim integer; win integer; request_actor uuid;
begin
  -- This RPC is granted ONLY to service_role, not to authenticated or anon.
  if p_action='rate_limit' then
    lim := (p_body->>'limit')::integer; win := (p_body->>'seconds')::integer;
    if length(p_body->>'bucket')>200 or lim not between 1 and 1000 or win not between 1 and 86400 then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    insert into app_private.rate_limits(bucket,window_at,hits) values(p_body->>'bucket',clock_timestamp(),1)
    on conflict(bucket) do update set
      hits=case when app_private.rate_limits.window_at <= clock_timestamp()-make_interval(secs=>win) then 1 else app_private.rate_limits.hits+1 end,
      window_at=case when app_private.rate_limits.window_at <= clock_timestamp()-make_interval(secs=>win) then clock_timestamp() else app_private.rate_limits.window_at end
    returning hits into n;
    return jsonb_build_object('allowed',n<=lim);
  end if;
  u := (p_body->>'userId')::uuid; s := (p_body->>'sessionId')::uuid;
  if u is null and p_action not in ('cancel_invitation','unlink_invitation') then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
  if p_action='recovery_grant' then
    if not exists(select 1 from auth.sessions where id=s and user_id=u and (not_after is null or not_after>now())) then
      raise exception using errcode='PT401',message='UNAUTHENTICATED'; end if;
    insert into app_private.session_guards(session_id,user_id) values(s,u) on conflict do nothing;
    if exists(select 1 from app_private.session_guards where session_id=s and revoked_at is not null) then
      raise exception using errcode='PT401',message='UNAUTHENTICATED'; end if;
    insert into app_private.recovery_grants(session_id,user_id,expires_at) values(s,u,now()+interval '10 minutes')
    on conflict do nothing; -- Never extend validity or reset consumption on replay.
    return jsonb_build_object('granted',true);
  elsif p_action='consume_recovery' then
    update app_private.recovery_grants set consumed_at=now()
    where session_id=s and user_id=u and consumed_at is null and expires_at>now()
      and exists(select 1 from app_private.session_guards where session_id=s and user_id=u and revoked_at is null)
      and exists(select 1 from auth.sessions where id=s and user_id=u and (not_after is null or not_after>now()));
    if not found then raise exception using errcode='PT401',message='RECOVERY_INVALID'; end if;
    return jsonb_build_object('consumed',true);
  elsif p_action='revoke_user' then
    -- Also deny old but previously unregistered provider sessions on later registration.
    update app_private.profiles set auth_revoked_before=clock_timestamp() where id=u;
    update app_private.session_guards set revoked_at=coalesce(revoked_at,now()) where user_id=u;
    return jsonb_build_object('revoked',true);
  elsif p_action in ('link_invitation','cancel_invitation','unlink_invitation') then
    -- Called only after Auth Admin inviteUserByEmail returned this identity.
    -- Only service_role can attest a BFF-verified request session. Derive the requesting
    -- actor from that live session, NOT the expected UUID or the invitee's userId.
    if p_body->>'expectedActor' is null then
      raise exception using errcode='PT422',message='EXPECTED_ACTOR_REQUIRED'; end if;
    select g.user_id into request_actor from app_private.session_guards g
    join auth.sessions a on a.id=g.session_id and a.user_id=g.user_id
    join app_private.profiles p on p.id=g.user_id
    where g.session_id=(p_body->>'requestSessionId')::uuid and g.revoked_at is null and p.active
      and (a.not_after is null or a.not_after>now())
      and (p.auth_revoked_before is null or a.created_at>p.auth_revoked_before);
    perform app_private.require_expected_actor((p_body->>'expectedActor')::uuid,request_actor);
    if not app_private.is_admin(request_actor) or exists(
      select 1 from app_private.students where (user_id=request_actor or invited_user_id=request_actor) and archived_at is not null
    ) then raise exception using errcode='PT403',message='FORBIDDEN'; end if;
    if p_action <> 'link_invitation' then
      -- cancel_invitation blocks the invited account (the BFF then rewrites its Auth identity);
      -- unlink_invitation frees the student record for a new invitation. Both can be repeated.
      select invited_user_id into u from app_private.students where id=(p_body->>'studentId')::uuid;
      if u is null then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
      perform pg_advisory_xact_lock(hashtextextended('identity:'||u::text,0));
      perform 1 from app_private.students where id=(p_body->>'studentId')::uuid and invited_user_id=u and version=(p_body->>'version')::bigint for update;
      if not found then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
      if p_action='cancel_invitation' then
        update app_private.profiles set full_name='Convite cancelado',phone=null,active=false,auth_revoked_before=clock_timestamp(),version=version+1,updated_at=now() where id=u;
        update app_private.session_guards set revoked_at=coalesce(revoked_at,now()) where user_id=u;
      else
        update app_private.students set invited_user_id=null,version=version+1,updated_at=now() where id=(p_body->>'studentId')::uuid;
        perform app_private.audit(request_actor,'student.invite_cancelled',(p_body->>'studentId')::uuid,jsonb_build_object('invitedUserId',u));
      end if;
      return jsonb_build_object('userId',u);
    end if;
    perform pg_advisory_xact_lock(hashtextextended('identity:'||u::text,0));
    if exists(select 1 from app_private.students where user_id=u) then
      raise exception using errcode='PT409',message='INVITATION_CONFLICT'; end if;
    update app_private.students set invited_user_id=u,version=version+1,updated_at=now()
    where id=(p_body->>'studentId')::uuid and user_id is null and invited_user_id is null and archived_at is null
      and version=(p_body->>'version')::bigint;
    if not found then raise exception using errcode='PT409',message='INVITATION_CONFLICT'; end if;
    perform app_private.audit(request_actor,'student.invited',(p_body->>'studentId')::uuid,jsonb_build_object('invitedUserId',u));
    return jsonb_build_object('invited',true);
  end if;
  raise exception using errcode='PT422',message='INVALID_INPUT';
end $$;

-- 9.
create or replace function app_private.guard_admin_archive() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists(select 1 from app_private.user_roles where user_id in (new.user_id, new.invited_user_id) and role = 'admin') then
    raise exception using errcode='PT409', message='CANNOT_ARCHIVE_ADMIN';
  end if;
  return new;
end $$;
drop trigger if exists studio_guard_admin_archive on app_private.students;
create trigger studio_guard_admin_archive before update of archived_at on app_private.students
  for each row when (old.archived_at is null and new.archived_at is not null) execute function app_private.guard_admin_archive();

revoke all on function app_private.plan_end(timestamptz,integer), app_private.plan_full_last_day(), app_private.rechain_after_void(),
  app_private.has_unavailable_bike(uuid), app_private.waitlist_notify(uuid,boolean), app_private.waitlist_on_reservation(), app_private.reminder_on_reschedule(),
  app_private.guard_admin_archive(), app_private.payment_dto(uuid), app_private.membership_dto(uuid) from public, anon, authenticated, service_role;
revoke all on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_asaas(text,jsonb), public.studio_payment_reviews(text,text,uuid),
  public.studio_privacy(text,uuid,jsonb,bigint,uuid), public.studio_read(text,uuid,jsonb), public.studio_auth_bridge(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payment_reviews(text,text,uuid),
  public.studio_privacy(text,uuid,jsonb,bigint,uuid), public.studio_read(text,uuid,jsonb) to authenticated;
grant execute on function public.studio_asaas(text,jsonb), public.studio_auth_bridge(text,jsonb) to service_role;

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
