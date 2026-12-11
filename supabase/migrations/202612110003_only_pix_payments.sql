-- O Studio aceita somente Pix (e cortesia, que é plano liberado sem cobrança).
-- Dinheiro, cartão e "outro" deixam de ser aceitos em qualquer pagamento novo.
-- Seguro em produção: antes de restringir, confere que não existe pagamento com outra forma
-- (se existir, aborta sem mudar nada para revisão manual). Idempotente.
begin;

do $$
begin
  if exists (select 1 from app_private.plan_payments where method not in ('pix', 'courtesy')) then
    raise exception 'Existem pagamentos com forma diferente de Pix/cortesia; revise-os antes de restringir. Nada foi alterado.';
  end if;
end $$;

alter table app_private.plan_payments drop constraint if exists plan_payments_method_valid;
alter table app_private.plan_payments add constraint plan_payments_method_valid check (method in ('pix', 'courtesy'));

commit;
