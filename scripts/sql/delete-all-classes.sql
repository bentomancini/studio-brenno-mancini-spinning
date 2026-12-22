-- APAGA TODAS AS AULAS do Studio (passadas e futuras) e tudo que depende delas:
-- reservas, presenças, uso de crédito de plano, lista de espera, avisos da aula,
-- lembretes, bikes vinculadas às aulas e séries de aulas.
-- Ficam: alunos, contas, planos, pagamentos, instrutores, bikes, configurações e auditoria.
-- NÃO é migração: rodar só quando quiser zerar a agenda (Supabase → SQL Editor).
-- Uma transação: qualquer erro desfaz tudo. Sem volta depois do commit.
begin;

select pg_advisory_xact_lock(70123);

update app_private.idempotency_operations set resource_id = null where resource_id is not null;
-- Avisos de pagamento ficam; só saem os ligados a aula/reserva/espera/mensagem.
delete from app_private.notification_outbox
where session_id is not null or reservation_id is not null or waitlist_id is not null or message_id is not null;
delete from app_private.class_messages;
delete from app_private.waitlist;
delete from app_private.credit_uses;
delete from app_private.attendance;
delete from app_private.reservations;
delete from app_private.session_bikes;
delete from app_private.class_sessions;
delete from app_private.session_series;

select (select count(*) from app_private.class_sessions) as aulas_restantes,
       (select count(*) from app_private.reservations) as reservas_restantes;

commit;
