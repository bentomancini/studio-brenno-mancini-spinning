-- Pix automático pelo Asaas: o plano é liberado sozinho quando o Pix cai.
--
-- Para cada pedido, o servidor cria no Asaas um código Pix só dele (QR estático
-- com o valor do pedido, de um pagamento só) e guarda aqui como link de método
-- 'pix' (payload = copia e cola). O aluno paga sem sair do app e sem informar
-- documento. O Asaas avisa pelo mesmo webhook do boleto/cartão; o evento traz
-- pixQrCodeId, que é o link_id gravado aqui.
-- Segurança: Pix com valor menor que o do pedido não libera nada
-- ('amount_mismatch', registrado na auditoria para o admin revisar).
-- Sem Asaas (ou se ele falhar), continua o Pix manual, conferido pelo admin.
--
-- Uma transação; seguro rodar de novo. Pode ser aplicada antes ou depois do deploy.
begin;

alter table app_private.asaas_links add column if not exists payload text;
alter table app_private.asaas_links alter column url drop not null;
alter table app_private.asaas_links drop constraint if exists asaas_links_method_check;
alter table app_private.asaas_links add constraint asaas_links_method_check check (method in ('boleto', 'card', 'pix'));
alter table app_private.asaas_links drop constraint if exists asaas_links_target_valid;
alter table app_private.asaas_links add constraint asaas_links_target_valid check (
  case when method = 'pix' then url is null and payload is not null and payload ~ '^000201' and length(payload) <= 1000
  else url is not null and payload is null end);

-- payment_dto (202612150001), só muda: checkoutLinks.pix = código copia e cola.
create or replace function app_private.payment_dto(p_id uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('id', p.id, 'studentId', p.student_id, 'planId', p.plan_id, 'planName', p.plan_name, 'kind', p.kind,
    'classCredits', p.class_credits, 'creditsLeft', case when p.kind = 'credits' and p.status = 'paid' then app_private.credits_left(p.id) end,
    'bookUntilPreviousDay', p.book_until_previous_day, 'amountCents', p.amount_cents, 'listPriceCents', p.list_price_cents,
    'durationDays', p.duration_days, 'reference', p.reference, 'status', p.status,
    'startsAt', p.starts_at, 'expiresAt', p.expires_at, 'decidedAt', p.decided_at, 'createdAt', p.created_at, 'version', p.version,
    'method', p.method, 'note', p.note, 'voidedAt', p.voided_at, 'voidReason', p.void_reason,
    'checkoutLinks', case when p.status = 'pending' then (select jsonb_object_agg(l.method, coalesce(l.url, l.payload)) from (
      select distinct on (method) method, url, payload from app_private.asaas_links where plan_payment_id = p.id order by method, created_at desc) l) end)
  from app_private.plan_payments p where p.id = p_id
$$;

-- studio_asaas (202612200001) + Pix: attach com payload, evento por pixQrCodeId, conferência do valor e pixIds em links.stale.
create or replace function public.studio_asaas(p_action text, p_body jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare pay app_private.plan_payments; evt text; evt_id text; ap jsonb; link text; ext text; ap_id text; billing text;
  start_at timestamptz; v_outcome text; new_method text; paid_cents bigint;
begin
  if p_action = 'checkout.attach' then
    perform app_private.keys(p_body, array['paymentId','linkId','url','payload','method'], array['paymentId','linkId','method']);
    select * into pay from app_private.plan_payments where id = (p_body->>'paymentId')::uuid for update;
    if not found then raise exception using errcode='PT404', message='NOT_FOUND'; end if;
    if pay.status <> 'pending' then raise exception using errcode='PT409', message='PAYMENT_NOT_PENDING'; end if;
    insert into app_private.asaas_links(link_id, plan_payment_id, method, url, payload)
      values (p_body->>'linkId', pay.id, p_body->>'method', p_body->>'url', p_body->>'payload');
    return app_private.payment_dto(pay.id);

  elsif p_action = 'event' then
    evt_id := p_body->>'id'; evt := p_body->>'event'; ap := p_body->'payment';
    if evt_id is null or evt is null or length(evt_id) > 100 or length(evt) > 80 then
      raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    ap_id := left(ap->>'id', 100); link := coalesce(ap->>'paymentLink', ap->>'pixQrCodeId'); ext := ap->>'externalReference'; billing := ap->>'billingType';
    insert into app_private.asaas_events(id, event, asaas_payment_id) values (evt_id, evt, ap_id) on conflict (id) do nothing;
    if not found then return jsonb_build_object('outcome', 'duplicate'); end if;

    -- Pelo link (qualquer link já aberto para o pedido); se faltar, pela referência do pedido.
    select p.* into pay from app_private.asaas_links l join app_private.plan_payments p on p.id = l.plan_payment_id where l.link_id = link;
    if not found and ext is not null then
      select p.* into pay from app_private.plan_payments p
      where p.reference = ext and exists (select 1 from app_private.asaas_links l where l.plan_payment_id = p.id);
    end if;
    if not found then
      update app_private.asaas_events set outcome='unknown_payment' where id=evt_id;
      return jsonb_build_object('outcome', 'unknown_payment');
    end if;
    update app_private.asaas_events set plan_payment_id=pay.id where id=evt_id;

    if evt in ('PAYMENT_CONFIRMED', 'PAYMENT_RECEIVED') then
      -- Mesma ordem de travas da confirmação do admin: aluno, depois pagamento.
      perform 1 from app_private.students where id = pay.student_id for update;
      select * into pay from app_private.plan_payments where id = pay.id for update;
      new_method := case when billing = 'BOLETO' then 'boleto' when billing in ('CREDIT_CARD','DEBIT_CARD') then 'card' when billing = 'PIX' then 'pix' else 'card' end;
      paid_cents := case when jsonb_typeof(ap->'value') = 'number' then round((ap->>'value')::numeric * 100) end;
      if pay.status = 'paid' then
        -- Same Asaas payment (redelivery or RECEIVED after CONFIRMED) or another installment of it: fine.
        -- Anything else is money received twice for one order (e.g. Pix confirmed by the admin + boleto).
        v_outcome := case when pay.provider_payment_id = ap_id
          or (coalesce(ap->>'installment', '') <> '' and pay.provider_payment_id is not null) then 'already_paid' else 'paid_twice' end;
      -- O código Pix copiado pode ser alterado por quem paga: valor menor (ou ausente) nunca libera; fica para o admin revisar.
      elsif billing = 'PIX' and (paid_cents is null or paid_cents < pay.amount_cents) then
        perform app_private.audit(null, 'payment.asaas.review', pay.id, jsonb_build_object('event', evt, 'reason', 'amount_mismatch', 'paidCents', paid_cents, 'amountCents', pay.amount_cents));
        v_outcome := 'amount_mismatch';
      -- Paid on Asaas: the money is in, so the plan is freed even if the order had been replaced or rejected.
      -- Not for an anonymized student (left for review).
      elsif pay.status in ('pending', 'cancelled', 'rejected')
          and not exists (select 1 from app_private.students where id = pay.student_id and anonymized_at is not null) then
        -- Pago no Asaas: o dinheiro entrou, então libera mesmo se o pedido tinha sido trocado.
        start_at := case when pay.kind='period' then greatest(now(), coalesce(app_private.plan_valid_until(pay.student_id), now())) else now() end;
        update app_private.plan_payments set status='paid', method=new_method, provider_payment_id=ap_id,
          starts_at=start_at, expires_at=start_at+make_interval(days=>pay.duration_days),
          decided_by=null, decided_at=now(), version=version+1 where id = pay.id;
        perform app_private.audit(null, 'payment.asaas.paid', pay.id, jsonb_build_object('studentId', pay.student_id, 'amountCents', pay.amount_cents, 'event', evt));
        v_outcome := 'paid';
      else
        v_outcome := 'not_pending';
      end if;
    elsif evt in ('PAYMENT_REFUNDED','PAYMENT_PARTIALLY_REFUNDED','PAYMENT_CHARGEBACK_REQUESTED','PAYMENT_CHARGEBACK_DISPUTE','PAYMENT_AWAITING_CHARGEBACK_REVERSAL') then
      perform app_private.audit(null, 'payment.asaas.review', pay.id, jsonb_build_object('event', evt));
      v_outcome := 'needs_review';
    else
      v_outcome := 'ignored';
    end if;
    update app_private.asaas_events set outcome=v_outcome where id=evt_id;
    -- linkIds: o servidor desativa todos os links do pedido depois de pago.
    return jsonb_build_object('outcome', v_outcome, 'paymentId', pay.id, 'studentId', pay.student_id,
      'linkIds', (select coalesce(jsonb_agg(link_id order by created_at), '[]') from app_private.asaas_links where plan_payment_id = pay.id));
  elsif p_action = 'links.stale' then
    -- Links of orders that are no longer pending and were not closed yet (the server deactivates them).
    -- linkIds: links de boleto/cartão; pixIds: códigos Pix (apagados por outro endereço no Asaas).
    return (select jsonb_build_object(
        'linkIds', coalesce(jsonb_agg(x.link_id order by x.created_at) filter (where x.method <> 'pix'), '[]'),
        'pixIds', coalesce(jsonb_agg(x.link_id order by x.created_at) filter (where x.method = 'pix'), '[]')) from (
      select l.link_id, l.method, l.created_at from app_private.asaas_links l join app_private.plan_payments p on p.id = l.plan_payment_id
      where l.closed_at is null and p.status <> 'pending' order by l.created_at limit 50) x);
  elsif p_action = 'links.closed' then
    perform app_private.keys(p_body, array['linkIds'], array['linkIds']);
    if jsonb_typeof(p_body->'linkIds') <> 'array' then raise exception using errcode='PT422', message='INVALID_INPUT'; end if;
    update app_private.asaas_links set closed_at = now() where closed_at is null and link_id in (select jsonb_array_elements_text(p_body->'linkIds'));
    return jsonb_build_object('ok', true);
  end if;
  raise exception using errcode='PT404', message='NOT_FOUND';
end $$;

revoke all on function public.studio_asaas(text, jsonb), app_private.payment_dto(uuid) from public, anon, authenticated, service_role;
grant execute on function public.studio_asaas(text, jsonb) to service_role;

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
