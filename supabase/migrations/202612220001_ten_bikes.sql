-- O Studio tem 10 bikes (decisão de 22/12/2026). Desfaz o excesso de 202612140001,
-- que completou o inventário até 12.
--
-- Só age quando há exatamente 12 bikes ativas com o mesmo padrão de nome e números
-- 1..12 ("1".."12", "01".."12", "Bike 1".."Bike 12"...). Em qualquer outro caso só
-- avisa e não muda nada; por isso rodar de novo não muda dados.
--
-- Nas aulas futuras (rascunho/publicadas que ainda não começaram):
--   1. reserva confirmada na bike 11 ou 12 passa para a bike livre de menor número
--      da mesma aula (1..10). Se a aula não tiver bike livre, a migração inteira é
--      desfeita com erro, para o admin resolver antes;
--   2. as bikes 11 e 12 saem do inventário da aula. Se uma reserva cancelada aponta
--      para elas, o vínculo fica (o histórico não é apagado) e a bike aparece no mapa
--      como indisponível;
--   3. a capacidade baixa até as bikes reserváveis (nunca abaixo das reservas
--      confirmadas nem de 1).
-- Depois as bikes 11 e 12 são arquivadas e marcadas indisponíveis. Aulas que já
-- começaram, concluídas ou canceladas não mudam.
-- Uma transação: qualquer erro desfaz tudo.
begin;

do $ten$
declare
  consistent boolean; numbers numeric[]; total integer;
  retired uuid[]; touched uuid[]; r record; free_bike uuid; target integer;
begin
  perform pg_advisory_xact_lock(70123);

  select count(*), count(distinct regexp_replace(label, '\d+$', '')) = 1 and bool_and(label ~ '\d+$'),
         array_agg(substring(label from '\d+$')::numeric order by substring(label from '\d+$')::numeric)
    into total, consistent, numbers
  from app_private.bikes where archived_at is null;

  if total <> 12 or not coalesce(consistent, false)
     or numbers is distinct from array[1,2,3,4,5,6,7,8,9,10,11,12]::numeric[] then
    raise notice 'ten_bikes: inventário não é "1 a 12" (% bikes ativas); nada foi alterado.', total;
    return;
  end if;

  select array_agg(id) into retired from app_private.bikes
  where archived_at is null and substring(label from '\d+$')::numeric in (11, 12);

  select array_agg(distinct c.id) into touched
  from app_private.class_sessions c join app_private.session_bikes sb on sb.session_id = c.id
  where sb.bike_id = any(retired) and c.status in ('draft', 'published') and c.starts_at > now();

  if touched is null then touched := '{}'; end if;
  perform 1 from app_private.class_sessions where id = any(touched) order by id for update;

  -- 1. Reservas confirmadas nas bikes 11/12 vão para uma bike livre da mesma aula.
  for r in select res.id, res.session_id, res.bike_id from app_private.reservations res
      where res.session_id = any(touched) and res.bike_id = any(retired) and res.status = 'confirmed'
      order by res.session_id, res.created_at, res.id for update of res
  loop
    select b.id into free_bike from app_private.session_bikes sb join app_private.bikes b on b.id = sb.bike_id
    where sb.session_id = r.session_id and b.archived_at is null and not b.unavailable and b.id <> all(retired)
      and not exists (select 1 from app_private.reservations o
        where o.session_id = r.session_id and o.bike_id = b.id and o.status = 'confirmed')
    order by substring(b.label from '\d+$')::numeric, b.label, b.id limit 1;
    if free_bike is null then
      raise exception 'ten_bikes: a aula % tem reserva na bike 11 ou 12 e nenhuma bike de 1 a 10 livre. Troque a bike dessa reserva (ou cancele) e rode de novo.', r.session_id;
    end if;
    update app_private.reservations set bike_id = free_bike, version = version + 1 where id = r.id;
    perform app_private.audit(null, 'reservation.bike_moved.ten_bikes', r.id,
      jsonb_build_object('sessionId', r.session_id, 'from', r.bike_id, 'to', free_bike));
  end loop;

  -- 2. Tira as bikes 11/12 do inventário das aulas futuras (menos o que o histórico usa).
  delete from app_private.session_bikes sb
  where sb.session_id = any(touched) and sb.bike_id = any(retired)
    and not exists (select 1 from app_private.reservations res where res.session_id = sb.session_id and res.bike_id = sb.bike_id);

  update app_private.bikes set archived_at = now(), unavailable = true, version = version + 1 where id = any(retired);
  for r in select id from unnest(retired) id loop
    perform app_private.audit(null, 'bike.archive.ten_bikes', r.id);
  end loop;

  -- 3. Capacidade até as bikes reserváveis (inventário mudou: versão sobe sempre).
  for r in select id, capacity from app_private.class_sessions where id = any(touched) order by id loop
    target := greatest(app_private.bookable_bikes(r.id),
      (select count(*)::integer from app_private.reservations where session_id = r.id and status = 'confirmed'), 1);
    update app_private.class_sessions set capacity = least(capacity, target), version = version + 1 where id = r.id;
    if r.capacity > target then
      perform app_private.audit(null, 'session.capacity.ten_bikes', r.id, jsonb_build_object('from', r.capacity, 'to', target));
    end if;
  end loop;

  raise notice 'ten_bikes: bikes 11 e 12 arquivadas; % aula(s) futura(s) ajustada(s).', cardinality(touched);
end $ten$;

commit;
