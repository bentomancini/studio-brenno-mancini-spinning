begin;

-- Plans and manual Pix payments. The Studio receives a static Pix (BR Code)
-- payment; an administrator confirms it. Nothing here talks to a bank.
create table if not exists app_private.billing_settings (
  singleton boolean primary key default true check (singleton),
  pix_key text check (length(pix_key) between 1 and 77),
  pix_name text check (length(pix_name) between 1 and 25),
  pix_city text check (length(pix_city) between 1 and 15),
  -- Off by default: publishing the feature must not lock out current students.
  require_plan boolean not null default false,
  version bigint not null default 1
);
insert into app_private.billing_settings(singleton) values (true) on conflict do nothing;

create table if not exists app_private.plans (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 60),
  description text check (length(description) <= 280),
  -- null = price not defined yet; such a plan can never be bought.
  price_cents integer check (price_cents between 100 and 10000000),
  duration_days integer not null check (duration_days between 1 and 730),
  active boolean not null default false,
  sort_order integer not null default 0,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  check (not active or price_cents is not null)
);

create table if not exists app_private.plan_payments (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references app_private.students(id),
  plan_id uuid not null references app_private.plans(id),
  -- Snapshot of what was offered at checkout; later plan edits never change it.
  plan_name text not null,
  amount_cents integer not null check (amount_cents between 100 and 10000000),
  duration_days integer not null check (duration_days between 1 and 730),
  reference text not null unique check (reference ~ '^[A-Z0-9]{6,25}$'),
  status text not null default 'pending' check (status in ('pending','paid','rejected','cancelled')),
  starts_at timestamptz,
  expires_at timestamptz,
  decided_by uuid references app_private.profiles(id),
  decided_at timestamptz,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  check ((status = 'paid') = (starts_at is not null and expires_at is not null and expires_at > starts_at))
);
create index if not exists plan_payments_student_idx on app_private.plan_payments(student_id, created_at desc, id);
create index if not exists plan_payments_status_idx on app_private.plan_payments(status, created_at desc, id);
create unique index if not exists plan_payments_one_pending_uq on app_private.plan_payments(student_id) where status = 'pending';

insert into app_private.plans(name, duration_days, sort_order)
select v.name, 30, v.sort_order from (values ('Plano 1', 1), ('Plano 2', 2), ('Plano 3', 3)) v(name, sort_order)
where not exists (select 1 from app_private.plans);

alter table app_private.billing_settings enable row level security;
alter table app_private.plans enable row level security;
alter table app_private.plan_payments enable row level security;
revoke all on app_private.billing_settings, app_private.plans, app_private.plan_payments from public, anon, authenticated, service_role;

-- Last instant covered by a confirmed payment, or null.
create or replace function app_private.plan_valid_until(p_student uuid) returns timestamptz
language sql stable set search_path = '' as $$
  select max(expires_at) from app_private.plan_payments where student_id = p_student and status = 'paid'
$$;

create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name,
    'amountCents', p.amount_cents, 'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version)
  from app_private.plan_payments p where p.id = p_id
$$;

create or replace function app_private.membership_dto(p_student uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'status', case when until.v > now() then 'active' when until.v is not null then 'expired' else 'none' end,
    'validUntil', until.v,
    'planName', (select plan_name from app_private.plan_payments where student_id = p_student and status = 'paid' order by expires_at desc, id limit 1),
    'pending', (select app_private.payment_dto(id) from app_private.plan_payments where student_id = p_student and status = 'pending'))
  from (select app_private.plan_valid_until(p_student) v) until
$$;

create or replace function app_private.plan_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', id, 'name', name, 'description', description, 'priceCents', price_cents,
    'durationDays', duration_days, 'active', active, 'sortOrder', sort_order, 'version', version)
  from app_private.plans where id = p_id
$$;

create or replace function app_private.pix_dto() returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('available', pix_key is not null and pix_name is not null and pix_city is not null,
    'key', pix_key, 'name', pix_name, 'city', pix_city)
  from app_private.billing_settings where singleton
$$;

-- Same signature and checks as before, plus the plan requirement. A plan must
-- cover the class start. Administrators bypass it, including on behalf of students.
create or replace function app_private.booking_reason(p_session uuid,p_student uuid,p_cancel boolean default false) returns text
language plpgsql stable set search_path = '' as $$
declare c app_private.class_sessions; p jsonb; n integer; begin
  select * into c from app_private.class_sessions where id=p_session;
  if not found then return 'NOT_FOUND'; end if;
  if not app_private.policies_ready() then return 'POLICY_UNCONFIGURED'; end if;
  if c.status <> 'published' then return 'SESSION_NOT_BOOKABLE'; end if;
  select policies into p from app_private.settings where singleton;
  if p_cancel then
    if p->'cancellation'->>'mode'='restricted' and
      c.starts_at < now()+make_interval(mins=>(p->'cancellation'->>'minNoticeMinutes')::integer)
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
    if p->'eligibility'->>'mode'='restricted' and
      (select count(*) from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
        where r.student_id=p_student and r.status='confirmed' and s.status='published') >= (p->'eligibility'->>'maxActiveReservations')::integer
    then return 'RESERVATION_LIMIT'; end if;
    if (select require_plan from app_private.billing_settings where singleton)
      and not app_private.is_admin(auth.uid())
      and not exists(select 1 from app_private.plan_payments where student_id=p_student and status='paid'
        and starts_at <= c.starts_at and expires_at > c.starts_at)
    then return 'PLAN_REQUIRED'; end if;
  end if;
  return null;
end $$;

create or replace function public.studio_billing(p_action text, p_id uuid default null, p_body jsonb default '{}', p_version bigint default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); st uuid; pl app_private.plans; pay app_private.plan_payments; bs app_private.billing_settings;
  ref text; start_at timestamptz; lim integer; offst integer; result jsonb; filter text;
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
    select * into pay from app_private.plan_payments where student_id=st and status='pending' for update;
    if found then
      if pay.plan_id=pl.id and pay.amount_cents=pl.price_cents and pay.duration_days=pl.duration_days then
        return app_private.payment_dto(pay.id); -- Same request again: keep the same Pix reference.
      end if;
      update app_private.plan_payments set status='cancelled',decided_by=u,decided_at=now(),version=version+1 where id=pay.id;
      perform app_private.audit(u,'payment.cancel',pay.id,jsonb_build_object('reason','replaced'));
    end if;
    ref := 'SBM' || upper(substr(replace(gen_random_uuid()::text,'-',''),1,12));
    insert into app_private.plan_payments(student_id,plan_id,plan_name,amount_cents,duration_days,reference)
    values(st,pl.id,pl.name,pl.price_cents,pl.duration_days,ref) returning * into pay;
    perform app_private.audit(u,'payment.create',pay.id,jsonb_build_object('planId',pl.id,'amountCents',pl.price_cents));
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
    perform app_private.keys(p_body,array['name','description','priceCents','durationDays','active','sortOrder'],
      case when p_action='admin.plans.create' then array['name','durationDays'] else '{}'::text[] end);
    if (p_body?'name' and (jsonb_typeof(p_body->'name')<>'string' or length(btrim(p_body->>'name'))=0))
      or (p_body?'description' and jsonb_typeof(p_body->'description') not in ('string','null'))
      or (p_body?'priceCents' and jsonb_typeof(p_body->'priceCents') not in ('number','null'))
      or (p_body?'durationDays' and jsonb_typeof(p_body->'durationDays')<>'number')
      or (p_body?'sortOrder' and jsonb_typeof(p_body->'sortOrder')<>'number')
      or (p_body?'active' and jsonb_typeof(p_body->'active')<>'boolean') then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    if p_action='admin.plans.create' then
      insert into app_private.plans(name,description,price_cents,duration_days,active,sort_order)
      values(btrim(p_body->>'name'),nullif(btrim(p_body->>'description'),''),(p_body->>'priceCents')::integer,(p_body->>'durationDays')::integer,
        coalesce((p_body->>'active')::boolean,false),coalesce((p_body->>'sortOrder')::integer,0)) returning * into pl;
    else
      update app_private.plans set
        name=case when p_body?'name' then btrim(p_body->>'name') else name end,
        description=case when p_body?'description' then nullif(btrim(p_body->>'description'),'') else description end,
        price_cents=case when p_body?'priceCents' then (p_body->>'priceCents')::integer else price_cents end,
        duration_days=case when p_body?'durationDays' then (p_body->>'durationDays')::integer else duration_days end,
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
    if lim not between 1 and 100 or offst not between 0 and 100000 or (filter is not null and filter not in ('pending','paid','rejected','cancelled')) then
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
    -- Student lock first (same order as checkout), then the payment row.
    perform 1 from app_private.students where id=st for update;
    select * into pay from app_private.plan_payments where id=p_id for update;
    if pay.status<>'pending' then raise exception using errcode='PT409',message='PAYMENT_NOT_PENDING'; end if;
    if p_version is distinct from pay.version then raise exception using errcode='PT409',message='VERSION_CONFLICT'; end if;
    if p_action='admin.payments.confirm' then
      -- Paying early extends the current plan instead of overlapping it.
      start_at := greatest(now(), coalesce(app_private.plan_valid_until(st), now()));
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

revoke all on all functions in schema app_private from public, anon, authenticated, service_role;
revoke all on function public.studio_billing(text,uuid,jsonb,bigint,uuid) from public, anon, authenticated, service_role;
grant execute on function public.studio_billing(text,uuid,jsonb,bigint,uuid) to authenticated;
commit;
