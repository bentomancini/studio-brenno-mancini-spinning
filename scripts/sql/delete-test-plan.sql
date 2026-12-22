-- Apaga o PLANO DE TESTE de R$ 1,00 e as compras feitas com ele (pedidos, uso de
-- crédito, links e avisos de pagamento). Supabase → SQL Editor; não é migração.
-- Só apaga se houver exatamente UM plano com preço (ou promoção) de R$ 1,00; senão
-- para com erro e não muda nada. Outros planos e pagamentos não são tocados.
-- Eventos do Asaas desse pedido ficam no registro, sem o vínculo.
-- Uma transação: qualquer erro desfaz tudo. Sem volta depois do commit.
begin;

do $plan$
declare plan_ids uuid[]; pay_ids uuid[]; plan_name text; n int;
begin
  select array_agg(id), min(name), count(*) into plan_ids, plan_name, n
  from app_private.plans where price_cents = 100 or promo_price_cents = 100;
  if n = 0 then raise exception 'delete_test_plan: nenhum plano de R$ 1,00 encontrado; nada foi apagado.'; end if;
  if n > 1 then raise exception 'delete_test_plan: há % planos de R$ 1,00; nada foi apagado. Me mande os nomes para escolher.', n; end if;

  select coalesce(array_agg(id), '{}') into pay_ids from app_private.plan_payments where plan_id = any(plan_ids);

  delete from app_private.notification_outbox where payment_id = any(pay_ids);
  update app_private.asaas_events set plan_payment_id = null where plan_payment_id = any(pay_ids);
  delete from app_private.asaas_links where plan_payment_id = any(pay_ids);
  delete from app_private.credit_uses where payment_id = any(pay_ids);
  delete from app_private.plan_payments where id = any(pay_ids);
  delete from app_private.plans where id = any(plan_ids);

  perform app_private.audit(null, 'admin.plans.delete.test_plan_script', plan_ids[1],
    jsonb_build_object('name', plan_name, 'payments', cardinality(pay_ids)));
  raise notice 'delete_test_plan: plano "%" apagado com % pedido(s).', plan_name, cardinality(pay_ids);
end $plan$;

select name as plano, price_cents / 100.0 as preco, active as ativo from app_private.plans order by sort_order, name;

commit;
