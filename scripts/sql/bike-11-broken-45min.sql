-- Sala do Studio (22/12/2026): 11 bikes em fileiras 4-3-4; a 11 (última da direita
-- da última fileira) está quebrada. Aulas de 45 minutos. Supabase → SQL Editor; não é migração.
--   * bikes 1 a 10 ativas e reserváveis; bike 11 ativa mas INDISPONÍVEL (aparece no
--     mapa riscada, ninguém reserva); qualquer outra bike (12...) arquivada;
--   * aulas futuras (rascunho/publicadas que não começaram) ficam com as bikes 1 a 11
--     no mapa, capacidade = bikes reserváveis (10, nunca abaixo das reservas);
--   * aulas futuras de 1 hora passam a durar 45 minutos.
-- Quando a 11 for consertada: Admin → Bicicletas → "Liberar para reserva" e rodar
-- de novo este script (com a linha marcada abaixo) para subir as vagas para 11.
-- Seguro rodar de novo. Uma transação: qualquer erro desfaz tudo.
begin;

do $bikes$
declare
  broken constant boolean := true;   -- bike 11 quebrada? (false depois do conserto)
  room uuid[] := '{}'; b uuid; n int; extra uuid[]; r record; target int; moved int := 0; shortened int := 0;
begin
  perform pg_advisory_xact_lock(70123);

  -- Bikes 1..11 pelo número no fim do nome (prefere a ativa se houver repetida).
  for n in 1..11 loop
    select id into b from app_private.bikes where substring(label from '\d+$')::numeric = n
      order by archived_at nulls first, label limit 1;
    if b is null then raise exception 'bike_11: não achei a bike %. Cadastre em Admin → Bicicletas e rode de novo.', n; end if;
    room := room || b;
  end loop;

  update app_private.bikes set archived_at = null, unavailable = false, version = version + 1
  where id = any(room[1:10]) and (archived_at is not null or unavailable);
  update app_private.bikes set archived_at = null, unavailable = broken, version = version + 1
  where id = room[11] and (archived_at is not null or unavailable is distinct from broken);

  select coalesce(array_agg(id), '{}') into extra from app_private.bikes where archived_at is null and not id = any(room);
  if exists (select 1 from app_private.reservations res join app_private.class_sessions c on c.id = res.session_id
      where res.bike_id = any(extra) and res.status = 'confirmed' and c.status in ('draft','published') and c.starts_at > now()) then
    raise exception 'bike_11: há reserva futura numa bike fora da sala (12 ou outra). Troque a bike dessa reserva e rode de novo.';
  end if;
  delete from app_private.session_bikes sb using app_private.class_sessions c
  where c.id = sb.session_id and sb.bike_id = any(extra) and c.status in ('draft','published') and c.starts_at > now()
    and not exists (select 1 from app_private.reservations res where res.session_id = sb.session_id and res.bike_id = sb.bike_id);
  update app_private.bikes set archived_at = now(), unavailable = true, version = version + 1 where id = any(extra);

  for r in select id, starts_at, ends_at, capacity from app_private.class_sessions
      where status in ('draft','published') and starts_at > now() order by starts_at, id for update
  loop
    if r.ends_at - r.starts_at = interval '1 hour' then
      update app_private.class_sessions set ends_at = r.starts_at + interval '45 minutes' where id = r.id;
      shortened := shortened + 1;
    end if;
    insert into app_private.session_bikes(session_id, bike_id) select r.id, unnest(room) on conflict do nothing;
    target := greatest(app_private.bookable_bikes(r.id),
      (select count(*)::int from app_private.reservations where session_id = r.id and status = 'confirmed'), 1);
    update app_private.class_sessions set capacity = target, version = version + 1 where id = r.id;
    moved := moved + 1;
  end loop;

  perform app_private.audit(null, 'admin.bikes.room_4_3_4.script', null,
    jsonb_build_object('broken11', broken, 'sessions', moved, 'shortened', shortened, 'archived', cardinality(extra)));
  raise notice 'bike_11: % aulas futuras ajustadas (% passaram para 45 min); % bike(s) extra arquivada(s).', moved, shortened, cardinality(extra);
end $bikes$;

select label as bike, case when archived_at is not null then 'arquivada' when unavailable then 'indisponivel' else 'ativa' end as situacao
from app_private.bikes order by substring(label from '\d+$')::numeric nulls last, label;

commit;
