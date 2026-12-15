-- Bikes "indisponíveis" + o Studio passa de 5 para 12 bikes.
--
-- 1. app_private.bikes.unavailable: a bike continua no inventário e aparece no mapa
--    da aula, mas não pode ser reservada (aluno nem admin). O admin liga/desliga em
--    Admin → Bicicletas (public.studio_bike_availability). Reservas já feitas nela
--    não são canceladas.
-- 2. Dados (uma única vez, quando a coluna ainda não existe):
--    * cria bikes até haver 12 ativas, seguindo o padrão de nome das atuais
--      ("1".."5" → "6".."12"; "01".."05" → "06".."12"; "Bike 1" → "Bike 6"...);
--    * a bike número 12 começa indisponível;
--    * aulas futuras (rascunho/publicadas) recebem as bikes novas, sem colocar a
--      mesma bike em duas aulas no mesmo horário, e a capacidade sobe até o número
--      de bikes disponíveis da aula (nunca desce).
-- 3. Leituras: mapa da aula e listas do admin trazem "unavailable" e ordenam pelo
--    número (2 antes de 10). Reserva recusa BIKE_UNAVAILABLE.
-- Uma transação: qualquer erro desfaz tudo. Seguro para rodar de novo (os dados só
-- entram na primeira vez).
begin;

-- 1 + 2. Coluna e dados, só na primeira execução.
do $data$
declare
  consistent boolean; pre text; width integer; maxn numeric; total integer; i numeric; lbl text; label12 text;
  s record; available integer;
begin
  if exists (select 1 from information_schema.columns
      where table_schema = 'app_private' and table_name = 'bikes' and column_name = 'unavailable') then
    raise notice 'bike_unavailable: coluna já existe; dados não foram alterados.';
    return;
  end if;
  alter table app_private.bikes add column unavailable boolean not null default false;

  -- Banco novo (testes, instalação do zero): só a coluna, sem inventário inventado.
  select count(*) into total from app_private.bikes where archived_at is null;
  if total = 0 then
    raise notice 'bike_unavailable: nenhuma bike ativa; nada a completar.';
    return;
  end if;

  -- Padrão do nome: prefixo comum + número no fim, com ou sem zero à esquerda.
  select count(distinct regexp_replace(label, '\d+$', '')) = 1 and bool_and(label ~ '\d+$'),
         min(regexp_replace(label, '\d+$', '')),
         max(substring(label from '\d+$')::numeric),
         max(case when substring(label from '\d+$') ~ '^0' then length(substring(label from '\d+$')) else 0 end)
    into consistent, pre, maxn, width
  from app_private.bikes where archived_at is null;
  if not coalesce(consistent, false) then
    raise notice 'bike_unavailable: nomes das bikes sem padrão numérico comum; novas bikes usam só o número.';
    pre := ''; width := 0; maxn := total;
  end if;

  i := maxn;
  while total < 12 loop
    i := i + 1;
    lbl := pre || case when width > 0 then lpad(i::text, width, '0') else i::text end;
    if exists (select 1 from app_private.bikes where label = lbl and archived_at is null) then continue; end if;
    if exists (select 1 from app_private.bikes where label = lbl) then
      update app_private.bikes set archived_at = null, version = version + 1 where label = lbl;
    else
      insert into app_private.bikes(label) values (lbl);
    end if;
    total := total + 1;
  end loop;

  label12 := pre || case when width > 0 then lpad('12', width, '0') else '12' end;
  update app_private.bikes set unavailable = true, version = version + 1 where label = label12 and archived_at is null;
  if not found then raise notice 'bike_unavailable: bike "%" não encontrada; nenhuma marcada como indisponível.', label12; end if;

  -- Aulas futuras: uma por vez, em ordem, para que cada uma veja as bikes já
  -- colocadas nas anteriores (regra: a mesma bike não fica em duas aulas sobrepostas).
  for s in select id, starts_at, ends_at, capacity from app_private.class_sessions
      where status in ('draft', 'published') and starts_at > now() order by starts_at, id for update
  loop
    insert into app_private.session_bikes(session_id, bike_id)
    select s.id, b.id from app_private.bikes b
    where b.archived_at is null
      and not exists (select 1 from app_private.session_bikes sb join app_private.class_sessions o on o.id = sb.session_id
        where sb.bike_id = b.id and o.id <> s.id and o.status in ('draft', 'published')
          and tstzrange(o.starts_at, o.ends_at) && tstzrange(s.starts_at, s.ends_at))
    on conflict do nothing;
    select count(*) into available from app_private.session_bikes sb join app_private.bikes b on b.id = sb.bike_id
      where sb.session_id = s.id and b.archived_at is null and not b.unavailable;
    if available > s.capacity then
      update app_private.class_sessions set capacity = available, version = version + 1 where id = s.id;
    end if;
  end loop;
end $data$;

-- 3a. Reserva: mesma função de 202610300003, com BIKE_UNAVAILABLE depois de BIKE_NOT_IN_SESSION.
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

-- 3b. studio_read (202612100001): session_bikes e admin.bikes trazem "unavailable"
--     e ordenam pelo número do nome. O resto é idêntico.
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
        'archivedAt',archived_at,'invited',invited_user_id is not null,'version',version) into result from app_private.students where id=p_id;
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

-- 3c. Busca do admin (202610300004): bikes trazem "unavailable" e a mesma ordem.
create or replace function public.studio_catalog_search(p_resource text, p_term text, p_limit integer default 30, p_offset integer default 0) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb; term text := btrim(p_term);
begin
  perform app_private.admin_actor();
  if p_resource not in ('students','instructors','bikes') or p_resource is null
     or term is null or length(term) not between 1 and 120
     or p_limit is null or p_limit not between 1 and 100
     or p_offset is null or p_offset not between 0 and 100000 then
    raise exception using errcode='PT422',message='INVALID_INPUT';
  end if;

  if p_resource='students' then
    select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'::jsonb),'limit',p_limit,'offset',p_offset) into result from (
      select jsonb_build_object('id',id,'userId',user_id,'fullName',full_name,'contactEmail',contact_email,'phone',phone,
        'archivedAt',archived_at,'invited',invited_user_id is not null,'version',version) dto
      from app_private.students
      where strpos(lower(full_name),lower(term))>0 or strpos(lower(coalesce(contact_email,'')),lower(term))>0
        or strpos(lower(coalesce(phone,'')),lower(term))>0
      order by full_name,id limit p_limit offset p_offset
    ) q;
  elsif p_resource='instructors' then
    select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'::jsonb),'limit',p_limit,'offset',p_offset) into result from (
      select jsonb_build_object('id',id,'name',name,'bio',bio,'archivedAt',archived_at,'version',version) dto
      from app_private.instructors where strpos(lower(name),lower(term))>0
      order by name,id limit p_limit offset p_offset
    ) q;
  else
    select jsonb_build_object('items',coalesce(jsonb_agg(dto),'[]'::jsonb),'limit',p_limit,'offset',p_offset) into result from (
      select jsonb_build_object('id',id,'label',label,'archivedAt',archived_at,'unavailable',unavailable,'version',version) dto
      from app_private.bikes where strpos(lower(label),lower(term))>0
      order by substring(label from '\d+$')::numeric nulls last,label,id limit p_limit offset p_offset
    ) q;
  end if;
  return result;
end $$;

-- 3d. Admin liga/desliga "indisponível". Mesma trava de inventário (70123) e
--     controle de versão dos outros comandos de bike. Não mexe em reservas.
create or replace function public.studio_bike_availability(p_id uuid, p_unavailable boolean, p_version bigint, p_expected_actor uuid default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare u uuid := app_private.admin_actor(); b app_private.bikes;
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
  end if;
  return jsonb_build_object('id',b.id,'label',b.label,'archivedAt',b.archived_at,'unavailable',b.unavailable,'version',b.version);
end $$;

revoke all on function app_private.booking_command(text,uuid,jsonb,text,uuid) from public, anon, authenticated, service_role;
revoke all on function public.studio_bike_availability(uuid,boolean,bigint,uuid) from public, anon, authenticated, service_role;
grant execute on function public.studio_bike_availability(uuid,boolean,bigint,uuid) to authenticated;

-- Mesmo repasse de dono de 202612110002: objetos novos seguem o código do Studio.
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
