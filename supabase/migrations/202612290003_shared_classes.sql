-- Dividir as aulas do pacote de 20 com outra pessoa (testes em tests/integration/shared-classes.test.ts).
--
--  1. plans.shareable: o plano deixa enviar aulas para outra pessoa. Só o pacote de 20. A compra guarda o
--     que valia no dia (plan_payments.shareable); quem já tem um pacote de 20 também pode dividir.
--  2. app_private.credit_gifts: quantas aulas do pacote ficaram com cada pessoa, que precisa ter conta. Elas
--     saem do saldo de quem comprou, valem até o vencimento do pacote e não podem ser enviadas adiante.
--  3. Quem recebeu reserva como qualquer aluno e a aula sai do que recebeu. Se cancelar no prazo, a aula volta
--     para quem recebeu. Quem comprou pode pegar de volta o que ainda não foi usado.
--  4. Pacote desfeito pelo admin: as aulas enviadas para os outros também deixam de valer.
--  5. Quem recebeu é avisado por e-mail e no celular (classes_received).
--
-- Rode depois da 202612290002. Uma transação; seguro rodar de novo. Pode ser aplicada antes ou depois do
-- deploy: até lá a opção de dividir não aparece.
begin;

do $$ begin
  if to_regprocedure('app_private.finance_actor()') is null then
    raise exception 'Rode antes o arquivo 202612290002_teacher_admin.sql. Nada foi mudado.';
  end if;
end $$;

-- 1. Planos que podem ser divididos.
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = 'app_private' and table_name = 'plans' and column_name = 'shareable') then
    alter table app_private.plans add column shareable boolean not null default false;
    alter table app_private.plan_payments add column shareable boolean not null default false;
    update app_private.plans set shareable = true where kind = 'credits' and class_credits = 20;
    update app_private.plans set description = '20 aulas para usar em até 90 dias. Dá para dividir com a família.', version = version + 1
    where shareable and description = '20 aulas para usar em até 90 dias.';
    update app_private.plan_payments p set shareable = true
    from app_private.plans pl where pl.id = p.plan_id and pl.shareable and p.kind = 'credits' and p.class_credits = 20;
  end if;
end $$;

create or replace function app_private.mark_shareable() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.shareable := new.kind = 'credits' and exists (select 1 from app_private.plans where id = new.plan_id and shareable);
  return new;
end $$;
drop trigger if exists studio_mark_shareable on app_private.plan_payments;
create trigger studio_mark_shareable before insert on app_private.plan_payments
  for each row execute function app_private.mark_shareable();

-- 2. Uma linha por pacote e pessoa. credits = aulas que estão com ela, contando as que já usou.
create table if not exists app_private.credit_gifts (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references app_private.plan_payments(id),
  student_id uuid not null references app_private.students(id),
  credits integer not null check (credits between 0 and 500),
  -- Chave do último envio: repetir o mesmo pedido (internet lenta, dois toques) não envia as aulas duas vezes.
  last_key text not null,
  created_at timestamptz not null default now(),
  unique (payment_id, student_id)
);
create index if not exists credit_gifts_student_idx on app_private.credit_gifts(student_id);
alter table app_private.credit_gifts enable row level security;
revoke all on table app_private.credit_gifts from public, anon, authenticated, service_role;

-- A reserva foi paga com uma aula recebida; null = aula do próprio aluno.
alter table app_private.credit_uses add column if not exists gift_id uuid references app_private.credit_gifts(id);
create index if not exists credit_uses_gift_idx on app_private.credit_uses(gift_id) where gift_id is not null;

create or replace function app_private.gift_left(p_gift uuid) returns integer
language sql stable set search_path = '' as $$
  select g.credits - (select count(*)::integer from app_private.credit_uses u join app_private.reservations r on r.id = u.reservation_id
    where u.gift_id = g.id and r.status = 'confirmed')
  from app_private.credit_gifts g where g.id = p_gift
$$;

-- credits_left (202611290001), só muda: o saldo de quem comprou não conta as aulas enviadas para outros.
create or replace function app_private.credits_left(p_payment uuid) returns integer
language sql stable set search_path = '' as $$
  select p.class_credits - (select count(*)::integer from app_private.credit_uses u join app_private.reservations r on r.id = u.reservation_id
      where u.payment_id = p.id and u.gift_id is null and r.status = 'confirmed')
    - (select coalesce(sum(g.credits), 0)::integer from app_private.credit_gifts g where g.payment_id = p.id)
  from app_private.plan_payments p where p.id = p_payment
$$;

-- De onde sai a aula: pacote próprio ou aulas recebidas, o que vencer primeiro.
create or replace function app_private.credit_source(p_student uuid, p_starts timestamptz) returns table(payment_id uuid, gift_id uuid)
language sql stable set search_path = '' as $$
  select x.payment_id, x.gift_id from (
    select p.id payment_id, null::uuid gift_id, p.expires_at from app_private.plan_payments p
    where p.student_id = p_student and p.status = 'paid' and p.kind = 'credits'
      and p.starts_at <= p_starts and p.expires_at > p_starts and app_private.credits_left(p.id) > 0
    union all
    select p.id, g.id, p.expires_at from app_private.credit_gifts g join app_private.plan_payments p on p.id = g.payment_id
    where g.student_id = p_student and p.status = 'paid'
      and p.starts_at <= p_starts and p.expires_at > p_starts and app_private.gift_left(g.id) > 0
  ) x order by x.expires_at, x.gift_id nulls first, x.payment_id limit 1
$$;
-- credit_payment (202611290001), só muda: conta também as aulas recebidas (usada por booking_reason).
create or replace function app_private.credit_payment(p_student uuid, p_starts timestamptz) returns uuid
language sql stable set search_path = '' as $$
  select payment_id from app_private.credit_source(p_student, p_starts)
$$;

-- 3. spend_class_credit (202611290001), só muda: aulas recebidas, e nenhuma aula sai de graça se o saldo acabar
-- entre a conferência (booking_reason) e este momento. Quem reserva travou o próprio cadastro, não o de quem
-- comprou o pacote, que pode estar pegando as aulas de volta ou tendo o pacote desfeito neste instante.
create or replace function app_private.spend_class_credit() returns trigger
language plpgsql set search_path = '' as $$
declare c app_private.class_sessions; src record; begin
  if new.status <> 'confirmed' then return new; end if;
  select * into c from app_private.class_sessions where id=new.session_id;
  if app_private.period_allows(new.student_id,c.starts_at,c.timezone) then return new; end if;
  select * into src from app_private.credit_source(new.student_id,c.starts_at);
  if src.payment_id is null then
    -- O saldo existia na conferência e acabou agora. O admin pode reservar para quem não tem plano.
    if auth.uid() is not null and not app_private.is_admin(auth.uid()) and (select require_plan from app_private.billing_settings where singleton) then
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
-- "Maria S.": o bastante para reconhecer alguém da família, sem mostrar o nome todo de quem digitou o e-mail errado.
create or replace function app_private.short_name(p_name text) returns text
language sql immutable set search_path = '' as $$
  select case when p_name = 'Aluno removido' or btrim(p_name) !~ '\s' then btrim(p_name)
    else regexp_replace(btrim(p_name), '\s.*$', '') || ' ' || upper(left(regexp_replace(btrim(p_name), '^.*\s', ''), 1)) || '.' end
$$;
-- As aulas enviadas e recebidas que ainda valem. studentName é sempre a outra pessoa.
create or replace function app_private.shared_dto(p_student uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'given', coalesce(jsonb_agg(x.dto order by x.created_at, x.id) filter (where x.giver = p_student), '[]'),
    'received', coalesce(jsonb_agg(x.dto order by x.expires_at, x.id) filter (where x.receiver = p_student), '[]'))
  from (
    select g.id, g.created_at, p.expires_at, p.student_id giver, g.student_id receiver, jsonb_build_object('id', g.id, 'paymentId', p.id, 'planName', p.plan_name,
      'studentName', app_private.short_name(s.full_name), 'credits', g.credits, 'left', app_private.gift_left(g.id), 'expiresAt', p.expires_at) dto
    from app_private.credit_gifts g join app_private.plan_payments p on p.id = g.payment_id
    join app_private.students s on s.id = case when p.student_id = p_student then g.student_id else p.student_id end
    where (p.student_id = p_student or g.student_id = p_student) and g.credits > 0 and p.status = 'paid' and p.expires_at > now()) x
$$;

-- payment_dto (202612260002), só muda: shareable e creditsShared.
create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name, 'kind', p.kind,
    'classCredits', p.class_credits, 'creditsLeft', case when p.kind = 'credits' and p.status = 'paid' then app_private.credits_left(p.id) end,
    'shareable', p.shareable, 'creditsShared', (select coalesce(sum(g.credits), 0) from app_private.credit_gifts g where g.payment_id = p.id),
    'bookUntilPreviousDay', p.book_until_previous_day, 'amountCents', p.amount_cents, 'listPriceCents', p.list_price_cents,
    'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version,
    'method', p.method, 'note', p.note, 'voidedAt', p.voided_at, 'voidReason', p.void_reason, 'manualPix', p.manual_pix,
    'checkoutLinks', case when p.status = 'pending' then (select jsonb_object_agg(l.method, coalesce(l.url, l.payload)) from (
      select distinct on (method) method, url, payload from app_private.asaas_links where plan_payment_id = p.id order by method, created_at desc) l) end)
  from app_private.plan_payments p where p.id = p_id
$$;

-- membership_dto (202612260002), só muda: as aulas recebidas contam no saldo, e shared.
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
    'pending', (select app_private.payment_dto(id) from app_private.plan_payments where student_id = p_student and status = 'pending'))
  from period, credit
$$;

-- 5. Aviso para quem recebeu (e-mail e celular), na mesma fila e na mesma transação dos outros.
alter table app_private.notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table app_private.notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received'));
alter table app_private.notification_outbox drop constraint if exists notification_outbox_shape_check;
alter table app_private.notification_outbox add constraint notification_outbox_shape_check check (case kind
  when 'session_cancelled' then session_id is not null and reservation_id is not null
  when 'class_reminder' then session_id is not null and reservation_id is not null
  when 'payment_confirmed' then payment_id is not null
  when 'plan_expiring' then payment_id is not null
  when 'waitlist_spot' then session_id is not null and waitlist_id is not null
  when 'class_message' then session_id is not null and message_id is not null
  when 'classes_received' then payment_id is not null and payload ? 'credits'
  else false end);
create index if not exists notification_outbox_classes_received_idx on app_private.notification_outbox(payment_id, created_at) where kind = 'classes_received';

-- studio_notifications_dispatch (202612110002), só muda: classes_received.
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
          or e#>>'{}' not in ('session_cancelled','class_reminder','payment_confirmed','plan_expiring','waitlist_spot','class_message','classes_received')) then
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
      (o.kind='class_reminder' and exists(select 1 from app_private.reservations r join app_private.class_sessions s on s.id=r.session_id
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

-- Enviar aulas e pegar de volta. Só quem comprou o pacote, com a própria conta.
create or replace function public.studio_credits(p_action text, p_body jsonb default '{}', p_key text default null, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.actor(); me uuid; other uuid; pay app_private.plan_payments; g app_private.credit_gifts; n integer; used integer; notified boolean := true;
begin
  perform app_private.require_expected_actor(p_expected_actor,u);
  -- Um pedido por vez de cada aluno: enviar aulas, pegar de volta e reservar mexem no mesmo saldo.
  select id into me from app_private.students where user_id=u and archived_at is null for no key update;
  if not found then raise exception using errcode='PT409',message='STUDENT_INACTIVE'; end if;

  if p_action='share' then
    perform app_private.keys(p_body,array['paymentId','email','credits'],array['paymentId','email','credits']);
    if p_key is null or p_key !~ '^[A-Za-z0-9_-]{8,128}$' then raise exception using errcode='PT422',message='IDEMPOTENCY_KEY_REQUIRED'; end if;
    if jsonb_typeof(p_body->'paymentId')<>'string' or jsonb_typeof(p_body->'email')<>'string' or jsonb_typeof(p_body->'credits')<>'number' then
      raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    n := (p_body->>'credits')::integer;
    if n not between 1 and 500 then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    select * into pay from app_private.plan_payments where id=(p_body->>'paymentId')::uuid and student_id=me;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    if pay.status<>'paid' or not pay.shareable or pay.expires_at<=now() then raise exception using errcode='PT409',message='PACK_NOT_SHAREABLE'; end if;
    -- O cadastro de aluno nasce quando a pessoa confirma o e-mail e entra pela primeira vez.
    select s.id into other from auth.users a join app_private.students s on s.user_id=a.id
    where lower(a.email)=lower(btrim(p_body->>'email')) and s.archived_at is null;
    if not found then raise exception using errcode='PT404',message='RECIPIENT_NOT_FOUND'; end if;
    if other=me then raise exception using errcode='PT409',message='RECIPIENT_IS_SELF'; end if;
    select * into g from app_private.credit_gifts where payment_id=pay.id and student_id=other;
    if g.last_key is distinct from p_key then
      if app_private.credits_left(pay.id) < n then raise exception using errcode='PT409',message='NOT_ENOUGH_CLASSES'; end if;
      insert into app_private.credit_gifts as x (payment_id,student_id,credits,last_key) values(pay.id,other,n,p_key)
      on conflict (payment_id,student_id) do update set credits=x.credits+excluded.credits,last_key=excluded.last_key
      returning * into g;
      perform app_private.audit(u,'credits.share',g.id,jsonb_build_object('paymentId',pay.id,'studentId',other,'credits',n));
      -- No máximo 10 avisos por pacote em 24 horas: enviar e pegar de volta sem parar não enche a caixa de ninguém.
      insert into app_private.notification_outbox(kind,student_id,user_id,payment_id,payload)
      select 'classes_received',s.id,s.user_id,pay.id,jsonb_build_object('credits',n) from app_private.students s
      where s.id=other and (select count(*) from app_private.notification_outbox where kind='classes_received' and payment_id=pay.id and created_at>now()-interval '24 hours') < 10;
      notified := found;
    end if;
    return jsonb_build_object('studentName',(select app_private.short_name(full_name) from app_private.students where id=other),'credits',n,'notified',notified);

  elsif p_action='take_back' then
    perform app_private.keys(p_body,array['giftId'],array['giftId']);
    if jsonb_typeof(p_body->'giftId')<>'string' then raise exception using errcode='PT422',message='INVALID_INPUT'; end if;
    -- for update: espera uma reserva que esteja sendo feita agora com estas aulas (ver spend_class_credit).
    select x.* into g from app_private.credit_gifts x join app_private.plan_payments p on p.id=x.payment_id
    where x.id=(p_body->>'giftId')::uuid and p.student_id=me for update of x;
    if not found then raise exception using errcode='PT404',message='NOT_FOUND'; end if;
    n := greatest(app_private.gift_left(g.id),0); used := g.credits-n;
    if n > 0 then
      update app_private.credit_gifts set credits=used where id=g.id;
      perform app_private.audit(u,'credits.take_back',g.id,jsonb_build_object('paymentId',g.payment_id,'studentId',g.student_id,'credits',n));
    end if;
    return jsonb_build_object('studentName',(select app_private.short_name(full_name) from app_private.students where id=g.student_id),'credits',n);
  end if;
  raise exception using errcode='PT404',message='NOT_FOUND';
end $$;

revoke all on function app_private.mark_shareable(), app_private.gift_left(uuid), app_private.credits_left(uuid), app_private.credit_source(uuid,timestamptz),
  app_private.credit_payment(uuid,timestamptz), app_private.spend_class_credit(), app_private.short_name(text), app_private.shared_dto(uuid),
  app_private.payment_dto(uuid), app_private.membership_dto(uuid) from public, anon, authenticated, service_role;
revoke all on function public.studio_credits(text,jsonb,text,uuid), public.studio_notifications_dispatch(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.studio_credits(text,jsonb,text,uuid) to authenticated;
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
