-- Tabela de preços de 29/12/2026, aula avulsa e desconto na primeira compra
-- (testes em tests/integration/first-purchase.test.ts).
--
--  1. Preços e prazos novos: pacote de 5 aulas R$ 280,00 (30 dias), de 10 R$ 450,00 (45 dias), de 20
--     R$ 700,00 (90 dias), mensal ilimitado R$ 389,90 (30 dias). Entra a aula avulsa: R$ 65,00 (15 dias).
--     Quem já comprou ou já tem pedido aberto continua com o valor e o prazo que viu.
--  2. plans.first_purchase_percent: desconto para o aluno que nunca pagou nada (cortesia não conta).
--     Começa com 50% só na aula avulsa. Depois do primeiro pagamento, tudo volta ao preço normal.
--     Pagamento desfeito pelo admin devolve o direito.
--  3. O desconto vale uma vez: pago um pedido com desconto, o outro que estiver aberto é cancelado, e um
--     Pix ou boleto antigo com desconto, pago depois, fica para o admin conferir (discount_used).
--  4. Muita gente ao mesmo tempo: cancelar uma reserva avisa a lista de espera, e o aviso esperava pelo
--     cadastro de quem estava reservando a mesma aula, que esperava pelo cancelamento (deadlock). O banco
--     desfazia um dos dois, às vezes o de quem só estava pagando (teste em tests/integration/chaos.test.ts).
--
-- Uma transação; seguro rodar de novo (não desfaz preços que você mudar depois no painel).
-- Pode ser aplicada antes ou depois do deploy.
begin;

-- 2. Desconto na primeira compra.
alter table app_private.plans add column if not exists first_purchase_percent integer;
alter table app_private.plans drop constraint if exists plans_first_purchase_valid;
alter table app_private.plans add constraint plans_first_purchase_valid check (first_purchase_percent between 1 and 90);
-- O pedido foi feito com o desconto da primeira compra.
alter table app_private.plan_payments add column if not exists first_purchase boolean not null default false;

create or replace function app_private.first_purchase_open(p_student uuid) returns boolean
language sql stable set search_path = '' as $$
  select not exists (select 1 from app_private.plan_payments where student_id = p_student and status = 'paid' and amount_cents > 0)
$$;
-- Preço da primeira compra; null = sem desconto, ou a promoção em vigor já é melhor.
create or replace function app_private.first_purchase_price(p_plan app_private.plans) returns integer
language sql stable set search_path = '' as $$
  select case when x.price < app_private.plan_price(p_plan) then x.price end
  from (select greatest(100, round(p_plan.price_cents * (100 - p_plan.first_purchase_percent) / 100.0))::integer price
    where p_plan.price_cents is not null and p_plan.first_purchase_percent is not null) x
$$;
create or replace function app_private.student_price(p_plan app_private.plans, p_student uuid) returns integer
language sql stable set search_path = '' as $$
  select coalesce(case when app_private.first_purchase_open(p_student) then app_private.first_purchase_price(p_plan) end, app_private.plan_price(p_plan))
$$;

-- plan_dto (202611290001), só muda: firstPurchasePercent e firstPurchasePriceCents.
create or replace function app_private.plan_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'name', p.name, 'description', p.description, 'kind', p.kind, 'classCredits', p.class_credits,
    'priceCents', p.price_cents, 'promoPriceCents', p.promo_price_cents, 'promoEndsAt', p.promo_ends_at,
    'effectivePriceCents', app_private.plan_price(p), 'onPromo', app_private.plan_price(p) is distinct from p.price_cents,
    'firstPurchasePercent', p.first_purchase_percent, 'firstPurchasePriceCents', app_private.first_purchase_price(p),
    'durationDays', p.duration_days, 'bookUntilPreviousDay', p.book_until_previous_day, 'active', p.active, 'sortOrder', p.sort_order, 'version', p.version)
  from app_private.plans p where p.id = p_id
$$;
-- O plano como este aluno vê: com o preço que ele vai pagar.
create or replace function app_private.student_plan_dto(p_id uuid, p_student uuid) returns jsonb
language sql stable set search_path = '' as $$
  select app_private.plan_dto(p.id) || jsonb_build_object('effectivePriceCents', app_private.student_price(p, p_student),
    'onPromo', app_private.student_price(p, p_student) is distinct from p.price_cents,
    'firstPurchase', app_private.student_price(p, p_student) is distinct from app_private.plan_price(p))
  from app_private.plans p where p.id = p_id
$$;

-- 3. Todo pedido com o preço da primeira compra fica marcado, pelo app ou lançado pelo admin.
create or replace function app_private.mark_first_purchase() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.first_purchase := new.amount_cents > 0 and app_private.first_purchase_open(new.student_id)
    and exists (select 1 from app_private.plans p where p.id = new.plan_id and app_private.first_purchase_price(p) = new.amount_cents);
  return new;
end $$;
drop trigger if exists studio_mark_first_purchase on app_private.plan_payments;
create trigger studio_mark_first_purchase before insert on app_private.plan_payments
  for each row execute function app_private.mark_first_purchase();
-- Desconto usado: o outro pedido com desconto que estiver aberto não pode mais ser pago por esse valor.
-- Quem confirma um pagamento já travou o aluno, então não há dois ao mesmo tempo.
create or replace function app_private.close_first_purchase() returns trigger
language plpgsql set search_path = '' as $$
begin
  update app_private.plan_payments set status = 'cancelled', decided_at = now(), version = version + 1
  where student_id = new.student_id and id <> new.id and first_purchase and status = 'pending';
  return null;
end $$;
drop trigger if exists studio_close_first_purchase on app_private.plan_payments;
create trigger studio_close_first_purchase after insert or update of status on app_private.plan_payments
  for each row when (new.first_purchase and new.status = 'paid') execute function app_private.close_first_purchase();

-- studio_billing (202612260002), só muda: o aluno vê e paga o preço dele, firstPurchasePercent nos planos
-- e firstPurchase em admin.memberships.
create or replace function public.studio_billing(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st uuid; pl app_private.plans; pay app_private.plan_payments; bs app_private.billing_settings;
  ref text; start_at timestamptz; lim integer; offst integer; result jsonb; filter text; price integer;
  plan_keys text[] := array['name','description','kind','classCredits','priceCents','promoPriceCents','promoEndsAt','durationDays','bookUntilPreviousDay','active','sortOrder','firstPurchasePercent'];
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
      'plans',(select coalesce(jsonb_agg(app_private.student_plan_dto(id,st) order by sort_order,name,id),'[]') from app_private.plans where active and price_cents is not null),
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
    price := app_private.student_price(pl,st);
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
    if p_body?'firstPurchasePercent' and jsonb_typeof(p_body->'firstPurchasePercent') not in ('number','null') then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    if p_action='admin.plans.create' then
      insert into app_private.plans(name,description,kind,class_credits,price_cents,promo_price_cents,promo_ends_at,duration_days,book_until_previous_day,active,sort_order,first_purchase_percent)
      values(btrim(p_body->>'name'),nullif(btrim(p_body->>'description'),''),coalesce(p_body->>'kind','period'),(p_body->>'classCredits')::integer,
        (p_body->>'priceCents')::integer,(p_body->>'promoPriceCents')::integer,(p_body->>'promoEndsAt')::timestamptz,(p_body->>'durationDays')::integer,
        coalesce((p_body->>'bookUntilPreviousDay')::boolean,false),coalesce((p_body->>'active')::boolean,false),coalesce((p_body->>'sortOrder')::integer,0),
        (p_body->>'firstPurchasePercent')::integer) returning * into pl;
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
        first_purchase_percent=case when p_body?'firstPurchasePercent' then (p_body->>'firstPurchasePercent')::integer else first_purchase_percent end,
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
    return (select coalesce(jsonb_agg(jsonb_build_object('studentId',s.id,'fullName',s.full_name,'archivedAt',s.archived_at,'firstPurchase',app_private.first_purchase_open(s.id))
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

-- studio_asaas (202612260003), só muda: discount_used.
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
      -- O desconto da primeira compra vale uma vez: outro pedido antigo com desconto não libera uma segunda aula.
      elsif pay.first_purchase and exists (select 1 from app_private.plan_payments o where o.student_id = pay.student_id and o.id <> pay.id and o.first_purchase and o.status = 'paid') then
        perform app_private.audit(null, 'payment.asaas.review', pay.id, jsonb_build_object('event', evt, 'reason', 'discount_used', 'paidCents', paid_cents, 'amountCents', pay.amount_cents));
        v_outcome := 'discount_used';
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
    -- Só agora liga o aviso ao pedido: a referência também trava o pagamento, e a trava do aluno vem sempre antes.
    update app_private.asaas_events set plan_payment_id=pay.id, outcome=v_outcome where id=evt_id;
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

-- studio_payment_reviews (202612260002), só muda: discount_used aparece para o admin.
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
      where e.reviewed_at is null and e.outcome in ('paid_twice', 'amount_mismatch', 'not_pending', 'needs_review', 'discount_used')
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

-- 4. Quem reserva continua sendo um por vez, mas o aviso da lista de espera não precisa mais esperar por ele.
-- booking_command (202612200001), só muda: for no key update no aluno.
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
    perform 1 from app_private.students where id=st and (archived_at is null or p_action='admin.cancel') for no key update;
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

-- studio_waitlist (202612110002), só muda: for no key update no aluno.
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
  select * into st from app_private.students where user_id=u for no key update;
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

-- 1. Tabela nova, na ordem em que aparece para o aluno. Cada linha só muda o que ainda está como antes.
update app_private.plans set name = 'Pacote de 5 aulas', price_cents = 28000, duration_days = 30,
  description = '5 aulas para usar em até 30 dias.', sort_order = 2, version = version + 1
where name = 'Pacote 5 aulas' and kind = 'credits' and class_credits = 5;
update app_private.plans set name = 'Pacote de 10 aulas', price_cents = 45000, duration_days = 45,
  description = '10 aulas para usar em até 45 dias.', sort_order = 3, version = version + 1
where name = 'Pacote 10 aulas' and kind = 'credits' and class_credits = 10;
update app_private.plans set name = 'Pacote de 20 aulas', price_cents = 70000, duration_days = 90,
  description = '20 aulas para usar em até 90 dias.', sort_order = 4, version = version + 1
where name = 'Pacote 20 aulas' and kind = 'credits' and class_credits = 20;
update app_private.plans set price_cents = 38990, sort_order = 5, version = version + 1
where name = 'Mensal ilimitado' and kind = 'period' and price_cents = 34990;
insert into app_private.plans(name, description, kind, class_credits, price_cents, duration_days, active, sort_order, first_purchase_percent)
select 'Aula avulsa', '1 aula para usar em até 15 dias.', 'credits', 1, 6500, 15, true, 1, 50
where not exists (select 1 from app_private.plans where kind = 'credits' and class_credits = 1);

revoke all on function app_private.first_purchase_open(uuid), app_private.first_purchase_price(app_private.plans), app_private.student_price(app_private.plans,uuid),
  app_private.plan_dto(uuid), app_private.student_plan_dto(uuid,uuid), app_private.mark_first_purchase(), app_private.close_first_purchase() from public, anon, authenticated, service_role;
revoke all on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_asaas(text,jsonb), public.studio_payment_reviews(text,text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payment_reviews(text,text,uuid) to authenticated;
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
