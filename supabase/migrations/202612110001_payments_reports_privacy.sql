-- Manual payments, undo, reports, public info, terms consent and LGPD (2026-12-11).
--
-- 1. plan_payments: method (pix|cash|card|courtesy|other), note (<= 200),
--    created_by, idempotency_key, voided_at/voided_by/void_reason and the new
--    status 'voided'. Amount may be 0; a courtesy is always 0. A voided payment
--    keeps its period for the records but no longer counts: every plan/credit
--    rule reads status='paid'.
-- 2. public.studio_payments_admin (admin):
--    - admin.payments.create: payment created ALREADY PAID (INSERT with
--      status='paid'), same start/expiry rule as admin.payments.confirm. Works
--      for students without an account (pre-registered). Idempotency-Key is
--      stored per admin. A pending Pix order of the same plan is closed.
--    - admin.payments.void: only 'paid'; PAYMENT_IN_USE when a credit of the
--      pack is in a confirmed reservation of a class that has not ended yet.
--      Unlimited plans can always be voided (bookings already made stay).
-- 3. public.studio_reports (admin): month report and CSV export rows.
-- 4. public.studio_public_info() (anon): policies, active plans and published
--    classes of the next 7 days. No personal data.
-- 5. profiles.terms_version/terms_accepted_at, recorded at sign-up from
--    raw_user_meta_data.terms_version (time = server time) by a SECOND trigger
--    on auth.users that runs after studio_auth_user_created (alphabetical
--    order). The new-user trigger of 202611300002 (admin rule by e-mail) is
--    left untouched. public.studio_privacy: me.terms, me.terms.accept,
--    me.export, admin.students.anonymize (the BFF then rewrites the Auth identity).
--
-- No notification trigger here: 202612110002 adds the payment notice.
-- Safe to re-run. Owner/grants follow 202612100002.
begin;

-- 1. Payments ---------------------------------------------------------------
alter table app_private.plan_payments
  add column if not exists method text not null default 'pix',
  add column if not exists note text,
  add column if not exists created_by uuid references app_private.profiles(id),
  add column if not exists idempotency_key text,
  add column if not exists voided_at timestamptz,
  add column if not exists voided_by uuid references app_private.profiles(id),
  add column if not exists void_reason text;

-- The status/amount checks of 202611290001 were auto-named: replace every check
-- that mentions these columns with the named checks below (re-run safe).
do $checks$
declare r record;
begin
  for r in select c.conname from pg_constraint c
    where c.conrelid = 'app_private.plan_payments'::regclass and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ~ '\m(status|amount_cents|method|note|void_reason|voided_at|idempotency_key)\M'
  loop
    execute format('alter table app_private.plan_payments drop constraint %I', r.conname);
  end loop;
end $checks$;

alter table app_private.plan_payments
  add constraint plan_payments_status_valid check (status in ('pending','paid','rejected','cancelled','voided')),
  add constraint plan_payments_amount_valid check (amount_cents between 0 and 10000000),
  add constraint plan_payments_list_price_valid check (list_price_cents >= amount_cents),
  -- A voided payment keeps the period it had when it was paid.
  add constraint plan_payments_period_valid check ((status in ('paid','voided')) = (starts_at is not null and expires_at is not null and expires_at > starts_at)),
  add constraint plan_payments_method_valid check (method in ('pix','cash','card','courtesy','other')),
  add constraint plan_payments_courtesy_free check (method <> 'courtesy' or amount_cents = 0),
  add constraint plan_payments_note_valid check (note is null or length(note) between 1 and 200),
  add constraint plan_payments_void_valid check ((status = 'voided') = (voided_at is not null)
    and (status <> 'voided' or length(void_reason) between 3 and 200)),
  add constraint plan_payments_key_valid check (idempotency_key is null
    or (created_by is not null and idempotency_key ~ '^[A-Za-z0-9_-]{8,128}$'));

create unique index if not exists plan_payments_manual_key_uq on app_private.plan_payments(created_by, idempotency_key) where idempotency_key is not null;
create index if not exists plan_payments_decided_idx on app_private.plan_payments(decided_at) where status in ('paid','voided');

-- 5. Consent and anonymization markers ---------------------------------------
alter table app_private.profiles
  add column if not exists terms_version text,
  add column if not exists terms_accepted_at timestamptz;
alter table app_private.profiles drop constraint if exists profiles_terms_valid;
alter table app_private.profiles add constraint profiles_terms_valid check ((terms_version is null) = (terms_accepted_at is null)
  and (terms_version is null or terms_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'));
alter table app_private.students add column if not exists anonymized_at timestamptz;

-- Payment DTO (202611290001) + method, note, voidedAt, voidReason.
create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name, 'kind', p.kind,
    'classCredits', p.class_credits, 'creditsLeft', case when p.kind = 'credits' and p.status = 'paid' then app_private.credits_left(p.id) end,
    'bookUntilPreviousDay', p.book_until_previous_day, 'amountCents', p.amount_cents, 'listPriceCents', p.list_price_cents,
    'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version,
    'method', p.method, 'note', p.note, 'voidedAt', p.voided_at, 'voidReason', p.void_reason)
  from app_private.plan_payments p where p.id = p_id
$$;

-- studio_billing (202611290001), only change: the admin list filter accepts 'voided'.
create or replace function public.studio_billing(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st uuid; pl app_private.plans; pay app_private.plan_payments; bs app_private.billing_settings;
  ref text; start_at timestamptz; lim integer; offst integer; result jsonb; filter text; price integer;
  plan_keys text[] := array['name','description','kind','classCredits','priceCents','promoPriceCents','promoEndsAt','durationDays','bookUntilPreviousDay','active','sortOrder'];
begin
  select id into st from app_private.students where user_id=u;
  if p_action like 'admin.%' then perform app_private.admin_actor(); end if;
  -- Every write binds the request to the actor that opened the form.
  if p_action in ('me.checkout','me.payment.cancel','admin.billing.update','admin.plans.create','admin.plans.update','admin.payments.confirm','admin.payments.reject') then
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
    if not (app_private.pix_dto()->>'available')::boolean then raise exception using errcode='PT409',message='PIX_UNCONFIGURED'; end if;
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

-- 2. Manual payment and undo (administrators only).
create or replace function public.studio_payments_admin(p_action text, p_id uuid default null, p_body jsonb default '{}', p_key text default null,
  p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); st uuid; s app_private.students; pl app_private.plans; pay app_private.plan_payments;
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

-- 3. Reports (administrators only). Months and days are America/Sao_Paulo.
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

-- 4. Public information (no login). Never personal data: no student, no
--    reservation identity, no contact data from the database.
create or replace function public.studio_public_info() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'policies', (select jsonb_build_object(
        'bookingMinNoticeMinutes', case when cfg.policies->'bookingWindow'->>'mode'='restricted' then (cfg.policies->'bookingWindow'->>'minNoticeMinutes')::integer end,
        'bookingMaxAdvanceMinutes', case when cfg.policies->'bookingWindow'->>'mode'='restricted' then (cfg.policies->'bookingWindow'->>'maxAdvanceMinutes')::integer end,
        'cancellationMinNoticeMinutes', case when cfg.policies->'cancellation'->>'mode'='restricted' then (cfg.policies->'cancellation'->>'minNoticeMinutes')::integer end,
        'maxActiveReservations', case when cfg.policies->'eligibility'->>'mode'='restricted' then (cfg.policies->'eligibility'->>'maxActiveReservations')::integer end,
        'requirePlan', coalesce((select bs.require_plan from app_private.billing_settings bs where bs.singleton), false))
      from app_private.settings cfg where cfg.singleton),
    'plans', (select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'description',p.description,'kind',p.kind,
        'classCredits',p.class_credits,'durationDays',p.duration_days,'priceCents',p.price_cents,
        'promoPriceCents',case when app_private.plan_price(p) is distinct from p.price_cents then app_private.plan_price(p) end)
        order by p.sort_order,p.name,p.id),'[]')
      from app_private.plans p where p.active and p.price_cents is not null),
    'nextClasses', (select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'startsAt',c.starts_at,'endsAt',c.ends_at,'timezone',c.timezone,
        'title',c.title,'instructorName',i.name,'capacity',c.capacity,
        'available',greatest(0,c.capacity-(select count(*) from app_private.reservations r where r.session_id=c.id and r.status='confirmed')))
        order by c.starts_at,c.id),'[]')
      from app_private.class_sessions c join app_private.instructors i on i.id=c.instructor_id
      where c.status='published' and c.starts_at > now() and c.starts_at < now()+interval '7 days'))
$$;

-- 5. Consent recorded at sign-up. Runs after studio_auth_user_created (which
--    creates the profile); only a well-formed version is kept, at server time.
create or replace function app_private.on_auth_user_terms() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_terms text := new.raw_user_meta_data->>'terms_version';
begin
  if v_terms is not null and v_terms ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    update app_private.profiles set terms_version=v_terms,terms_accepted_at=now()
    where id=new.id and terms_version is null;
  end if;
  return new;
end $$;
-- Managed Supabase allows CREATE TRIGGER on auth.users but may refuse DROP:
-- create it only when missing (re-run safe without dropping).
do $trigger$
begin
  if not exists (select 1 from pg_trigger where tgrelid = 'auth.users'::regclass and tgname = 'studio_auth_user_terms') then
    create trigger studio_auth_user_terms after insert on auth.users
    for each row execute function app_private.on_auth_user_terms();
  end if;
end $trigger$;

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
    -- Already anonymized: only report the accounts again so the BFF can finish the Auth step.
    if s.anonymized_at is null then
      if p_version is distinct from s.version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
      -- Classes that have not started yet: free the spot. Past reservations stay (records).
      update app_private.reservations set status='cancelled',cancelled_at=now(),cancelled_by=u,version=version+1
      where student_id=s.id and status='confirmed'
        and session_id in (select c.id from app_private.class_sessions c where c.starts_at > now());
      update app_private.students set full_name='Aluno removido',contact_email=null,phone=null,
        archived_at=coalesce(archived_at,now()),anonymized_at=now(),version=version+1,updated_at=now() where id=s.id;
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

revoke all on function app_private.payment_dto(uuid), app_private.on_auth_user_terms() from public, anon, authenticated, service_role;
revoke all on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payments_admin(text,uuid,jsonb,text,bigint,uuid),
  public.studio_reports(text,jsonb), public.studio_public_info(), public.studio_privacy(text,uuid,jsonb,bigint,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.studio_billing(text,uuid,jsonb,bigint,uuid), public.studio_payments_admin(text,uuid,jsonb,text,bigint,uuid),
  public.studio_reports(text,jsonb), public.studio_privacy(text,uuid,jsonb,bigint,uuid) to authenticated;
grant execute on function public.studio_public_info() to anon, authenticated;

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
  end if;
end $owner$;

commit;
