-- Professor com acesso de admin, sem nada de dinheiro (testes em tests/integration/teacher-admin.test.ts).
--
--  1. app_private.staff_admins: e-mails que entram como admin sem ver pagamentos. Guarda só o hash (sha256
--     do e-mail em minúsculas), porque este arquivo é público. A conta vem do cadastro normal, com
--     confirmação de e-mail; se já existir, vira admin aqui. Manter igual a src/lib/server/admins.ts.
--  2. app_private.sees_finance: só Bento e Brenno. Pagamentos, planos e preços, Pix, parcelas, situação do
--     plano dos alunos, receita e exportação de pagamentos passam a exigir isso no banco.
--  3. Relatório do mês: o professor recebe aulas, alunos, ocupação e presenças, sem receita e sem planos.
--
-- Rode depois da 202612290001. Se rodar a 202612290001 de novo algum dia, rode esta de novo em seguida.
-- Uma transação; seguro rodar de novo. Pode ser aplicada antes ou depois do deploy.
begin;

do $$ begin
  if to_regprocedure('app_private.first_purchase_open(uuid)') is null then
    raise exception 'Rode antes o arquivo 202612290001_prices_first_class.sql. Nada foi mudado.';
  end if;
end $$;

create table if not exists app_private.staff_admins (
  email_hash text primary key check (email_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
alter table app_private.staff_admins enable row level security;
revoke all on table app_private.staff_admins from public, anon, authenticated, service_role;
insert into app_private.staff_admins(email_hash) values ('ca7efe9b19a3dbcc59a6fbbc0d1caac811a65ae867c1d67fb048248820c3db03') on conflict do nothing;

create or replace function app_private.staff_admin(p_email text) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from app_private.staff_admins where email_hash = encode(sha256(convert_to(lower(p_email),'UTF8')),'hex'))
$$;

-- is_admin (202611300002) + professores.
create or replace function app_private.is_admin(p_user uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from app_private.user_roles ur
    join auth.users u on u.id = ur.user_id
    where ur.user_id = p_user and ur.role = 'admin'
      and (lower(u.email) in ('bentomancini@gmail.com', 'brenno.mancini@gmail.com') or u.email like '%@example.invalid' or app_private.staff_admin(u.email))
  )
$$;

-- Quem vê dinheiro. Lista de quem pode, não de quem não pode: um admin novo começa sem ver.
create or replace function app_private.sees_finance(p_user uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from app_private.user_roles ur
    join auth.users u on u.id = ur.user_id
    where ur.user_id = p_user and ur.role = 'admin'
      and (lower(u.email) in ('bentomancini@gmail.com', 'brenno.mancini@gmail.com') or (u.email like '%@example.invalid' and not app_private.staff_admin(u.email)))
  )
$$;

create or replace function app_private.finance_actor() returns uuid
language plpgsql stable set search_path = '' as $$
declare u uuid := app_private.admin_actor(); begin
  if not app_private.sees_finance(u) then raise exception using errcode='PT403',message='FORBIDDEN'; end if;
  return u;
end $$;

-- on_auth_user_created (202611300002) + professores.
create or replace function app_private.on_auth_user_created() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(new.email);
  v_role text := case when v_email in ('bentomancini@gmail.com', 'brenno.mancini@gmail.com') or app_private.staff_admin(v_email) then 'admin' else 'student' end;
begin
  insert into app_private.profiles(id, full_name)
  values (new.id, coalesce(nullif(left(trim(new.raw_user_meta_data->>'full_name'),120),''),
    case v_email when 'bentomancini@gmail.com' then 'Bento Mancini' when 'brenno.mancini@gmail.com' then 'Brenno Mancini' else 'Aluno' end))
  on conflict (id) do nothing;
  insert into app_private.user_roles(user_id, role) values (new.id, v_role)
  on conflict (user_id) do update set role = v_role;
  return new;
end $$;

-- Se a conta já existir, vira admin agora.
update app_private.user_roles ur set role = 'admin'
from auth.users u
where u.id = ur.user_id and app_private.staff_admin(u.email) and ur.role <> 'admin';

-- studio_billing (202612290001), só muda: as ações de admin exigem finance_actor.
create or replace function public.studio_billing(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st uuid; pl app_private.plans; pay app_private.plan_payments; bs app_private.billing_settings;
  ref text; start_at timestamptz; lim integer; offst integer; result jsonb; filter text; price integer;
  plan_keys text[] := array['name','description','kind','classCredits','priceCents','promoPriceCents','promoEndsAt','durationDays','bookUntilPreviousDay','active','sortOrder','firstPurchasePercent'];
begin
  select id into st from app_private.students where user_id=u;
  if p_action like 'admin.%' then perform app_private.finance_actor(); end if;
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

-- studio_payments_admin (202612110001), só muda: exige finance_actor.
create or replace function public.studio_payments_admin(p_action text, p_id uuid default null, p_body jsonb default '{}', p_key text default null,
  p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.finance_actor(); st uuid; s app_private.students; pl app_private.plans; pay app_private.plan_payments;
  amount integer; v_note text; v_reason text; start_at timestamptz; ref text;
begin
  perform app_private.require_expected_actor(p_expected_actor,u);

  if p_action='admin.payments.create' then
    perform app_private.keys(p_body,array['studentId','planId','method','amountCents','note'],array['studentId','planId','method']);
    if p_key is null or p_key !~ '^[A-Za-z0-9_-]{8,128}$' then raise exception using errcode='PT422',message='IDEMPOTENCY_KEY_REQUIRED'; end if;
    if jsonb_typeof(p_body->'studentId')<>'string' or jsonb_typeof(p_body->'planId')<>'string'
      or jsonb_typeof(p_body->'method')<>'string' or p_body->>'method' not in ('pix','cash','card','courtesy','other')
      or (p_body?'amountCents' and jsonb_typeof(p_body->'amountCents') not in ('number','null'))
      or (p_body?'note' and jsonb_typeof(p_body->'note') not in ('string','null')) then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- A courtesy is always free, whatever amount was sent.
    amount := case when p_body->>'method'='courtesy' then 0 else (p_body->>'amountCents')::integer end;
    v_note := nullif(btrim(coalesce(p_body->>'note','')),'');
    if (amount is not null and amount not between 0 and 10000000) or length(v_note) > 200 then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    st := (p_body->>'studentId')::uuid;
    -- Student lock first (same order as checkout, confirm and booking).
    select * into s from app_private.students where id=st for update;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    -- The same key again returns the same payment; a different intent is a conflict.
    select * into pay from app_private.plan_payments where created_by=u and idempotency_key=p_key;
    if found then
      if pay.student_id=st and pay.plan_id=(p_body->>'planId')::uuid and pay.method=p_body->>'method'
        and (amount is null or pay.amount_cents=amount) and pay.note is not distinct from v_note then
        return app_private.payment_dto(pay.id) || jsonb_build_object('studentName',s.full_name,'membership',app_private.membership_dto(st));
      end if;
      raise exception using errcode='PT409',message='IDEMPOTENCY_CONFLICT';
    end if;
    if s.archived_at is not null then raise exception using errcode='PT409',message='STUDENT_INACTIVE'; end if;
    -- Any existing plan (also inactive ones); without a price the amount is required.
    select * into pl from app_private.plans where id=(p_body->>'planId')::uuid;
    if not found then raise exception using errcode='PT409',message='PLAN_UNAVAILABLE'; end if;
    amount := coalesce(amount, app_private.plan_price(pl));
    if amount is null then raise exception using errcode='PT409',message='PLAN_UNAVAILABLE'; end if;
    -- Same rule as admin.payments.confirm.
    start_at := case when pl.kind='period' then greatest(now(), coalesce(app_private.plan_valid_until(st), now())) else now() end;
    ref := 'MAN' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,12));
    insert into app_private.plan_payments(student_id,plan_id,plan_name,kind,class_credits,book_until_previous_day,amount_cents,list_price_cents,
      duration_days,reference,status,starts_at,expires_at,decided_by,decided_at,method,note,created_by,idempotency_key)
    values(st,pl.id,pl.name,pl.kind,pl.class_credits,pl.book_until_previous_day,amount,greatest(coalesce(pl.price_cents,amount),amount),
      pl.duration_days,ref,'paid',start_at,start_at+make_interval(days=>pl.duration_days),u,now(),p_body->>'method',v_note,u,p_key)
    returning * into pay;
    -- An open Pix order of the same plan was paid another way: close it.
    update app_private.plan_payments set status='cancelled',decided_by=u,decided_at=now(),version=version+1
    where student_id=st and status='pending' and plan_id=pl.id;
    perform app_private.audit(u,'admin.payments.create',pay.id,jsonb_build_object('studentId',st,'planId',pl.id,'method',pay.method,'amountCents',amount));
    return app_private.payment_dto(pay.id) || jsonb_build_object('studentName',s.full_name,'membership',app_private.membership_dto(st));

  elsif p_action='admin.payments.void' then
    perform app_private.keys(p_body,array['reason'],array['reason']);
    if jsonb_typeof(p_body->'reason')<>'string' or length(btrim(p_body->>'reason')) not between 3 and 200 then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    v_reason := btrim(p_body->>'reason');
    select student_id into st from app_private.plan_payments where id=p_id;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    perform 1 from app_private.students where id=st for update;
    select * into pay from app_private.plan_payments where id=p_id for update;
    if pay.status<>'paid' then raise exception using errcode='PT409',message='PAYMENT_NOT_PAID'; end if;
    if p_version is distinct from pay.version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
    -- A pack credit booked for a class that has not ended cannot lose its payment.
    if pay.kind='credits' and exists(select 1 from app_private.credit_uses cu
        join app_private.reservations r on r.id=cu.reservation_id
        join app_private.class_sessions c on c.id=r.session_id
        where cu.payment_id=pay.id and r.status='confirmed' and c.status<>'cancelled' and c.ends_at>now()) then
      raise exception using errcode='PT409',message='PAYMENT_IN_USE'; end if;
    update app_private.plan_payments set status='voided',voided_at=now(),voided_by=u,void_reason=v_reason,version=version+1 where id=p_id;
    perform app_private.audit(u,'admin.payments.void',p_id,jsonb_build_object('studentId',st,'amountCents',pay.amount_cents));
    return app_private.payment_dto(p_id) || jsonb_build_object('studentName',(select full_name from app_private.students where id=st),
      'membership',app_private.membership_dto(st));
  end if;
  raise exception using errcode='PT404',message='NOT_FOUND';
end $$;

-- studio_payment_reviews (202612290001), só muda: exige finance_actor.
create or replace function public.studio_payment_reviews(p_action text, p_event text default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.finance_actor(); ev app_private.asaas_events;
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

-- studio_asaas_settings (202612150001), só muda: mudar as parcelas exige finance_actor (ler continua livre, o aluno usa).
create or replace function public.studio_asaas_settings(p_installments integer default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); n integer;
begin
  if u is null then raise exception using errcode='PT401', message='UNAUTHENTICATED'; end if;
  if p_installments is not null then
    perform app_private.finance_actor();
    perform app_private.require_expected_actor(p_expected_actor, u);
    if p_installments not between 1 and 12 then raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    update app_private.billing_settings set card_max_installments=p_installments, version=version+1 where singleton;
    perform app_private.audit(u, 'admin.billing.installments', null, jsonb_build_object('cardMaxInstallments', p_installments));
  end if;
  select card_max_installments into n from app_private.billing_settings where singleton;
  return jsonb_build_object('cardMaxInstallments', coalesce(n, 1));
end $$;

-- studio_reports (202612150001), só muda: sem dinheiro para o professor.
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
    -- O professor vê aulas, alunos e presenças; nada de receita nem de planos vendidos.
    if not app_private.sees_finance(u) then
      result := result - array['revenueCents','revenueByMethod','paymentsCount','courtesyCount','expiringNext7Days'];
    end if;
    return result;

  elsif p_action in ('export.payments','export.reservations') then
    if p_action='export.payments' then perform app_private.finance_actor(); end if;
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

revoke all on function app_private.staff_admin(text), app_private.is_admin(uuid), app_private.sees_finance(uuid), app_private.finance_actor(), app_private.on_auth_user_created()
  from public, anon, authenticated, service_role;
revoke all on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payments_admin(text,uuid,jsonb,text,bigint,uuid), public.studio_payment_reviews(text,text,uuid),
  public.studio_asaas_settings(integer,uuid), public.studio_reports(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payments_admin(text,uuid,jsonb,text,bigint,uuid), public.studio_payment_reviews(text,text,uuid),
  public.studio_asaas_settings(integer,uuid), public.studio_reports(text,jsonb) to authenticated;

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
