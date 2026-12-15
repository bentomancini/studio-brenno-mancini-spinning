-- Pagamento por boleto e cartão pelo Asaas (o Pix manual continua igual).
--
-- Fluxo: o aluno toca em "Boleto" ou "Cartão"; o servidor cria o pedido pendente
-- (mesmo checkout do Pix), abre um link de pagamento no Asaas só daquela forma
-- (boleto sempre à vista; cartão com o parcelamento do admin) e registra o link
-- aqui (studio_asaas 'checkout.attach'). Todos os links do pedido ficam guardados:
-- se o aluno trocar de forma, um link antigo pago ainda cai no pedido certo.
-- O aluno informa os próprios dados e paga na página do Asaas: o app não recebe
-- nem guarda documento ou cartão.
-- O Asaas avisa por webhook; studio_asaas 'event' grava cada evento uma vez
-- (id do evento é a chave) e, em PAYMENT_CONFIRMED/PAYMENT_RECEIVED, libera o
-- plano com a mesma regra da confirmação do admin. Estorno/contestação ficam
-- registrados para o admin revisar (não desfazem nada sozinhos).
--
-- Também: formas 'boleto' e 'card' em pagamentos, parcelamento máximo do cartão
-- configurável pelo admin (1 a 12, começa à vista) e 'boleto' no relatório.
-- Uma transação; seguro rodar de novo.
begin;

alter table app_private.plan_payments add column if not exists provider_payment_id text;
alter table app_private.plan_payments drop constraint if exists plan_payments_provider_payment_valid;
alter table app_private.plan_payments add constraint plan_payments_provider_payment_valid check (provider_payment_id is null or length(provider_payment_id) between 1 and 100);

create table if not exists app_private.asaas_links (
  link_id text primary key check (length(link_id) between 1 and 100),
  plan_payment_id uuid not null references app_private.plan_payments(id),
  method text not null check (method in ('boleto', 'card')),
  url text not null check (url ~ '^https://[^[:space:]]+$' and length(url) <= 500),
  created_at timestamptz not null default now()
);
create index if not exists asaas_links_payment_idx on app_private.asaas_links(plan_payment_id, created_at);
revoke all on app_private.asaas_links from public, anon, authenticated, service_role;

alter table app_private.plan_payments drop constraint if exists plan_payments_method_valid;
alter table app_private.plan_payments add constraint plan_payments_method_valid check (method in ('pix', 'courtesy', 'boleto', 'card'));

alter table app_private.billing_settings add column if not exists card_max_installments integer not null default 1;
alter table app_private.billing_settings drop constraint if exists billing_settings_installments_valid;
alter table app_private.billing_settings add constraint billing_settings_installments_valid check (card_max_installments between 1 and 12);

-- Cada evento do Asaas uma única vez (o Asaas reenvia o mesmo id).
create table if not exists app_private.asaas_events (
  id text primary key check (length(id) between 1 and 100),
  event text not null check (length(event) between 1 and 80),
  asaas_payment_id text check (asaas_payment_id is null or length(asaas_payment_id) <= 100),
  plan_payment_id uuid references app_private.plan_payments(id),
  outcome text not null default 'received',
  received_at timestamptz not null default now()
);
create index if not exists asaas_events_payment_idx on app_private.asaas_events(plan_payment_id, received_at);
revoke all on app_private.asaas_events from public, anon, authenticated, service_role;
-- Como todas as tabelas privadas: RLS ligada e nenhuma política (só as funções do Studio acessam).
alter table app_private.asaas_links enable row level security;
alter table app_private.asaas_events enable row level security;

-- payment_dto (202612110001) + checkoutLinks {boleto?, card?}: link mais recente de cada forma, só enquanto pendente.
create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name, 'kind', p.kind,
    'classCredits', p.class_credits, 'creditsLeft', case when p.kind = 'credits' and p.status = 'paid' then app_private.credits_left(p.id) end,
    'bookUntilPreviousDay', p.book_until_previous_day, 'amountCents', p.amount_cents, 'listPriceCents', p.list_price_cents,
    'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version,
    'method', p.method, 'note', p.note, 'voidedAt', p.voided_at, 'voidReason', p.void_reason,
    'checkoutLinks', case when p.status = 'pending' then (select jsonb_object_agg(l.method, l.url) from (
      select distinct on (method) method, url from app_private.asaas_links where plan_payment_id = p.id order by method, created_at desc) l) end)
  from app_private.plan_payments p where p.id = p_id
$$;

-- studio_reports (202612110001), só muda: 'boleto' em revenueByMethod.
create or replace function public.studio_reports(p_action text, p_body jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); zone constant text := 'America/Sao_Paulo';
  m date; d_from date; d_to date; t_from timestamptz; t_to timestamptz; result jsonb;
begin
  if p_action='month' then
    perform app_private.keys(p_body,array['month'],array['month']);
    if jsonb_typeof(p_body->'month')<>'string' or p_body->>'month' !~ '^[0-9]{4}-(0[1-9]|1[0-2])$' then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    m := to_date(p_body->>'month' || '-01','YYYY-MM-DD');
    t_from := m::timestamp at time zone zone;
    t_to := (m + interval '1 month') at time zone zone;
    with pays as (
      -- Revenue is counted on the day the payment was confirmed/registered.
      select p.method, p.amount_cents from app_private.plan_payments p
      where p.status='paid' and p.decided_at >= t_from and p.decided_at < t_to
    ), ses as (
      select c.id, c.capacity, c.ends_at <= now() held,
        (select count(*) from app_private.reservations r where r.session_id=c.id and r.status='confirmed') booked
      from app_private.class_sessions c
      where c.starts_at >= t_from and c.starts_at < t_to and c.status in ('published','completed')
    )
    select jsonb_build_object(
      'month', p_body->>'month',
      'revenueCents', (select coalesce(sum(amount_cents),0) from pays),
      'revenueByMethod', (select jsonb_build_object(
        'pix', coalesce(sum(amount_cents) filter (where method='pix'),0),
        'cash', coalesce(sum(amount_cents) filter (where method='cash'),0),
        'card', coalesce(sum(amount_cents) filter (where method='card'),0),
        'boleto', coalesce(sum(amount_cents) filter (where method='boleto'),0),
        'courtesy', coalesce(sum(amount_cents) filter (where method='courtesy'),0),
        'other', coalesce(sum(amount_cents) filter (where method='other'),0)) from pays),
      'paymentsCount', (select count(*) from pays),
      'courtesyCount', (select count(*) from pays where method='courtesy'),
      -- Booked a class of the month or had a plan valid at some point of the month.
      'activeStudents', (select count(*) from (
        select r.student_id from app_private.reservations r join ses on ses.id=r.session_id where r.status='confirmed'
        union
        select p.student_id from app_private.plan_payments p where p.status='paid' and p.starts_at < t_to and p.expires_at > t_from) a),
      'newStudents', (select count(*) from app_private.students where created_at >= t_from and created_at < t_to),
      'classesHeld', (select count(*) from ses where held),
      'reservationsConfirmed', (select coalesce(sum(booked),0) from ses),
      'attendancePresent', (select count(*) from app_private.attendance a join app_private.reservations r on r.id=a.reservation_id
        join ses on ses.id=r.session_id where a.status='present'),
      'attendanceAbsent', (select count(*) from app_private.attendance a join app_private.reservations r on r.id=a.reservation_id
        join ses on ses.id=r.session_id where a.status='absent'),
      'occupancyPct', (select coalesce(round(avg(least(booked,capacity)*100.0/capacity),1),0) from ses where held),
      -- Relative to now: plans ending within 7 days with nothing paid that lasts longer.
      'expiringNext7Days', (select coalesce(jsonb_agg(jsonb_build_object('studentId',s.id,'studentName',s.full_name,'phone',s.phone,
          'planName',p.plan_name,'expiresAt',p.expires_at,
          'creditsLeft',case when p.kind='credits' then app_private.credits_left(p.id) end) order by p.expires_at,s.full_name,p.id),'[]')
        from app_private.plan_payments p join app_private.students s on s.id=p.student_id
        where p.status='paid' and p.expires_at > now() and p.expires_at <= now()+interval '7 days' and s.archived_at is null
          and not exists(select 1 from app_private.plan_payments q where q.student_id=p.student_id and q.status='paid' and q.expires_at > p.expires_at))
    ) into result;
    return result;

  elsif p_action in ('export.payments','export.reservations') then
    perform app_private.keys(p_body,array['from','to'],array['from','to']);
    if jsonb_typeof(p_body->'from')<>'string' or jsonb_typeof(p_body->'to')<>'string'
      or p_body->>'from' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or p_body->>'to' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    d_from := (p_body->>'from')::date; d_to := (p_body->>'to')::date;
    -- At most 366 calendar days, both ends included.
    if d_to < d_from or d_to - d_from > 365 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    t_from := d_from::timestamp at time zone zone;
    t_to := (d_to + 1)::timestamp at time zone zone;
    if p_action='export.payments' then
      select coalesce(jsonb_agg(jsonb_build_object('date',to_char(coalesce(p.decided_at,p.created_at) at time zone zone,'DD/MM/YYYY'),
          'studentName',s.full_name,'planName',p.plan_name,'method',p.method,'amountCents',p.amount_cents,'status',p.status,
          'reference',p.reference,'note',p.note) order by coalesce(p.decided_at,p.created_at),p.id),'[]') into result
      from app_private.plan_payments p join app_private.students s on s.id=p.student_id
      where coalesce(p.decided_at,p.created_at) >= t_from and coalesce(p.decided_at,p.created_at) < t_to;
    else
      select coalesce(jsonb_agg(jsonb_build_object('date',to_char(c.starts_at at time zone c.timezone,'DD/MM/YYYY'),
          'time',to_char(c.starts_at at time zone c.timezone,'HH24:MI'),'title',c.title,'studentName',s.full_name,'bike',b.label,
          'status',r.status,'attendance',coalesce(a.status,'unmarked')) order by c.starts_at,c.id,s.full_name,r.created_at,r.id),'[]') into result
      from app_private.reservations r join app_private.class_sessions c on c.id=r.session_id
      join app_private.students s on s.id=r.student_id
      left join app_private.bikes b on b.id=r.bike_id left join app_private.attendance a on a.reservation_id=r.id
      where c.starts_at >= t_from and c.starts_at < t_to;
    end if;
    perform app_private.audit(u,'admin.reports.'||p_action,null,jsonb_build_object('from',d_from,'to',d_to));
    return jsonb_build_object('items',result);
  end if;
  raise exception using errcode='PT404',message='NOT_FOUND';
end $$;

-- Servidor (service_role) → banco. Nunca exposto a alunos/admins.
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
        v_outcome := case when pay.provider_payment_id is null or pay.provider_payment_id = ap_id
          or coalesce(ap->>'installment', '') <> '' then 'already_paid' else 'paid_twice' end;
      elsif pay.status in ('pending', 'cancelled') then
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
  end if;
  raise exception using errcode='PT404', message='NOT_FOUND';
end $$;

-- Parcelamento máximo no cartão. Qualquer usuário logado lê (a tela de planos
-- mostra); só admin muda, com o ator esperado.
create or replace function public.studio_asaas_settings(p_installments integer default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); n integer;
begin
  if u is null then raise exception using errcode='PT401', message='UNAUTHENTICATED'; end if;
  if p_installments is not null then
    perform app_private.admin_actor();
    perform app_private.require_expected_actor(p_expected_actor, u);
    if p_installments not between 1 and 12 then raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    update app_private.billing_settings set card_max_installments=p_installments, version=version+1 where singleton;
    perform app_private.audit(u, 'admin.billing.installments', null, jsonb_build_object('cardMaxInstallments', p_installments));
  end if;
  select card_max_installments into n from app_private.billing_settings where singleton;
  return jsonb_build_object('cardMaxInstallments', coalesce(n, 1));
end $$;

revoke all on function public.studio_asaas(text, jsonb), public.studio_asaas_settings(integer, uuid) from public, anon, authenticated, service_role;
grant execute on function public.studio_asaas(text, jsonb) to service_role;
grant execute on function public.studio_asaas_settings(integer, uuid) to authenticated;
revoke all on function app_private.payment_dto(uuid) from public, anon, authenticated, service_role;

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
