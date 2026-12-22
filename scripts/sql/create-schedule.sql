-- Cria a agenda fixa do Studio (Supabase → SQL Editor). Não é migração.
--   Segunda a sexta: 06, 07, 17, 18 e 19 h.  Sábado e domingo: 07, 08, 09 e 10 h.
--   Aulas de 45 minutos, nome = dia da semana ("Segunda-feira"...), instrutor Gabriel
--   (criado se não existir), publicadas, aluno escolhe a bike, todas as bikes ativas
--   no mapa (a quebrada aparece riscada) e capacidade = bikes reserváveis.
--   De agora até a data final abaixo; horários que já passaram ficam de fora.
-- Seguro rodar de novo (ou com outra data final): não duplica aula que já existe
-- no mesmo horário. Uma transação: qualquer erro desfaz tudo.
begin;

do $schedule$
declare
  final_date constant date := date '2027-06-30';   -- último dia com aulas
  tz constant text := 'America/Sao_Paulo';
  weekday_hours constant int[] := array[6, 7, 17, 18, 19];
  weekend_hours constant int[] := array[7, 8, 9, 10];
  names constant text[] := array['Domingo','Segunda-feira','Terça-feira','Quarta-feira','Quinta-feira','Sexta-feira','Sábado'];
  duration constant interval := interval '45 minutes';
  teacher uuid; bike_ids uuid[]; bookable int; d date; h int; starts timestamptz; sid uuid; created int := 0; skipped int := 0;
begin
  perform pg_advisory_xact_lock(70123);
  perform app_private.require_timezone(tz);
  if not app_private.policies_ready() then
    raise exception 'create_schedule: configure as políticas em Admin → Configurações antes de publicar aulas.';
  end if;

  select id into teacher from app_private.instructors where lower(name) = 'gabriel' and archived_at is null order by id limit 1;
  if teacher is null then
    insert into app_private.instructors(name) values ('Gabriel') returning id into teacher;
    perform app_private.audit(null, 'admin.instructors.create.schedule_script', teacher);
  end if;

  select array_agg(id order by substring(label from '\d+$')::numeric nulls last, label) into bike_ids
  from app_private.bikes where archived_at is null;
  select count(*) into bookable from app_private.bikes where archived_at is null and not unavailable;
  if bookable = 0 then raise exception 'create_schedule: nenhuma bike ativa e reservável.'; end if;

  d := (now() at time zone tz)::date;
  while d <= final_date loop
    foreach h in array case when extract(isodow from d) >= 6 then weekend_hours else weekday_hours end loop
      starts := (d + make_time(h, 0, 0)) at time zone tz;
      if starts <= now() then continue; end if;
      -- Já existe aula (rascunho/publicada) começando nesse horário: mantém a que existe.
      if exists (select 1 from app_private.class_sessions where starts_at = starts and status in ('draft', 'published')) then
        skipped := skipped + 1; continue;
      end if;
      -- Alguma bike ocupada por outra aula publicada que encosta nesse horário: erro (não cria pela metade).
      if exists (select 1 from app_private.session_bikes sb join app_private.class_sessions s on s.id = sb.session_id
          where sb.bike_id = any(bike_ids) and s.status = 'published'
            and tstzrange(s.starts_at, s.ends_at, '[)') && tstzrange(starts, starts + duration, '[)')) then
        raise exception 'create_schedule: outra aula publicada usa as bikes em % (%). Ajuste ou cancele essa aula e rode de novo.', d, h;
      end if;
      insert into app_private.class_sessions(title, instructor_id, starts_at, ends_at, timezone, capacity, bike_mode, status)
      values (names[extract(dow from d)::int + 1], teacher, starts, starts + duration, tz, bookable, 'required', 'published')
      returning id into sid;
      insert into app_private.session_bikes(session_id, bike_id) select sid, unnest(bike_ids);
      created := created + 1;
    end loop;
    d := d + 1;
  end loop;

  perform app_private.audit(null, 'admin.sessions.create.schedule_script', null,
    jsonb_build_object('created', created, 'skipped', skipped, 'until', final_date));
  raise notice 'create_schedule: % aulas criadas, % já existiam (até %).', created, skipped, final_date;
end $schedule$;

select count(*) filter (where c.starts_at > now()) as aulas_futuras,
       min(c.starts_at at time zone c.timezone) as primeira, max(c.starts_at at time zone c.timezone) as ultima,
       min(c.capacity) as vagas_min, max(c.capacity) as vagas_max
from app_private.class_sessions c where c.status = 'published';

commit;
