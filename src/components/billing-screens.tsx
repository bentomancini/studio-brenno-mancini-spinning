'use client';
import Link from 'next/link';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { billingUpdate, planCreate, planUpdate, type AdminBillingDTO, type AsaasCheckoutDTO, type AsaasConfigDTO, type AsaasPixDTO, type AsaasPixStatusDTO, type MembershipDTO, type MercadoPagoStatusDTO, type PaymentDTO, type PaymentReviewDTO, type PaymentReviewsDTO, type PixDTO, type PlanDTO, type PlanKind, type StudentBillingDTO, type StudentMembershipDTO } from '@/contracts';
import { calendarDaysUntil, dateInZone, isStudioDay, STUDIO_TIMEZONE, studioRange } from '@/lib/ui/format';
import { pausedText, RequestError } from '@/lib/ui/api';
import { plainText } from '@/lib/ui/extras';
import { revalidateStudio, useResource, useSettled, useUnsavedChanges } from '@/lib/ui/hooks';
import { cardInstallments, formatCents, pixPayload } from '@/lib/pix';
import { studioWhatsappLink } from '@/lib/ui/studio-info';
import type { PageResult } from '@/lib/ui/types';
import { Button, Empty, ErrorState, Field, focusInvalid, Icon, Loading, Modal, Notice, PageHeading, Pager } from './ui';
import { useActorUsable, usePrivateApi } from './private-actor';
import product from './product.module.css';
import v2 from './v2.module.css';
import styles from './billing.module.css';
import { ReceivedClasses, ShareClasses } from './shared-classes';
import { endingFirst } from '@/lib/ui/credits';
import { ManualPaymentDialog, PaymentExtraLine, PaymentStatusBadge, paymentStatusLabels, VoidPaymentDialog } from './payment-tools';
import type { AdminPaymentV2, PaymentStatusV2, PaymentV2 } from '@/lib/ui/types-v2';

const paymentLabels = paymentStatusLabels;
const dateOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { timeZone: STUDIO_TIMEZONE, day: '2-digit', month: '2-digit', year: 'numeric' });
const durationLabel = (days: number) => days % 30 === 0 ? `${days / 30} ${days === 30 ? 'mês' : 'meses'}` : `${days} ${days === 1 ? 'dia' : 'dias'}`;

const creditsLabel = (credits: number) => `${credits} ${credits === 1 ? 'aula restante' : 'aulas restantes'}`;
const planSummary = (plan: Pick<PlanDTO, 'kind' | 'classCredits' | 'durationDays' | 'bookUntilPreviousDay'>) => plan.kind === 'credits'
  ? `${plan.classCredits} ${plan.classCredits === 1 ? 'aula' : 'aulas'} · validade de ${plan.durationDays} dias`
  : `Aulas ilimitadas por ${durationLabel(plan.durationDays)}${plan.bookUntilPreviousDay ? ' · reserve até o dia anterior' : ''}`;

// The last pack is still in date, but every class was used: "venceu" would be wrong.
const usedUp = (membership: MembershipDTO) => membership.status === 'expired' && (!!membership.creditsUsedUp || !membership.lastExpiredAt);
export function membershipState(membership: MembershipDTO) {
  const parts: string[] = [];
  if (membership.validUntil) parts.push(`${membership.planName ?? 'Plano'} · até ${dateOnly(membership.validUntil)}`);
  if (membership.credits > 0) parts.push(`${creditsLabel(membership.credits)}${membership.creditsExpireAt ? ` · até ${dateOnly(membership.creditsExpireAt)}` : ''}`);
  if (parts.length) return { tone: 'positive', label: parts.join(' + ') };
  if (membership.pending) return { tone: 'warning', label: `Aguardando pagamento · ${membership.pending.planName}` };
  if (membership.status === 'expired') return { tone: 'negative', label: usedUp(membership) ? 'Aulas do pacote acabaram' : `Vencido em ${dateOnly(membership.lastExpiredAt!)}` };
  return { tone: '', label: 'Sem plano' };
}
export function MembershipBadge({ membership }: { membership: MembershipDTO }) {
  const state = membershipState(membership);
  return <span className={`badge ${state.tone} ${styles.membershipBadge}`}><Icon name="card" size={14} />{state.label}</span>;
}
function PaymentBadge({ status }: { status: PaymentStatusV2 }) { return <PaymentStatusBadge status={status} />; }

/* ---------- Aluno ---------- */

// Shown on the student home: a call to action without an active plan, and a
// discreet status line (credits/validity) while the plan is active.
export function PlanCallout({ data }: { data?: StudentBillingDTO }) {
  const membership = data?.membership;
  if (!data || !membership) return null;
  if (membership.status === 'active') return <PlanStatusLine billing={data} />;
  const pending = !!membership.pending; const expired = membership.status === 'expired';
  const title = pending ? 'Falta pagar o seu plano' : usedUp(membership) ? 'Suas aulas acabaram' : expired ? 'Seu plano venceu' : 'Escolha seu plano';
  const first = data.plans.find(plan => plan.firstPurchase);
  const text = pending
    ? `${membership.pending!.planName} (${formatCents(membership.pending!.amountCents)}). Toque para ver o Pix. Se já pagou, é só aguardar.`
    : `${first ? `Primeira compra com ${first.firstPurchasePercent}% de desconto: ${first.name} por ${formatCents(first.effectivePriceCents)}.` : 'Escolha uma aula avulsa, um pacote ou o mensal ilimitado e pague por Pix.'}${data.requirePlan ? ' Sem um plano ativo, não é possível reservar aulas.' : ''}`;
  return <Link href="/aluno/planos" className={`${styles.planCallout} ${pending ? styles.planCalloutPending : ''}`} prefetch={true}>
    <span className={styles.planCalloutIcon} aria-hidden="true"><Icon name="card" size={26} /></span>
    <span className={styles.planCalloutText}><strong>{title}</strong><span>{text}</span></span>
    <span className={styles.planCalloutCta}>{pending ? 'Pagar com Pix' : expired ? 'Renovar plano' : 'Ver planos'}<Icon name="arrow" /></span>
  </Link>;
}

const dayMonthOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { timeZone: STUDIO_TIMEZONE, day: '2-digit', month: '2-digit' });
// "Pacote de 10 aulas · 7 aulas restantes · até 10/03" or "Mensal ilimitado · até 10/03".
export function planStatus(billing: StudentBillingDTO, now = Date.now()) {
  const { membership } = billing; const parts: string[] = []; let warning = '';
  if (membership.validUntil) {
    parts.push(`${membership.planName ?? 'Plano'} · até ${dayMonthOnly(membership.validUntil)}`);
    // Calendar days in the Studio's zone: a plan ending at 18:00 today is "hoje", not "amanhã".
    const days = calendarDaysUntil(membership.validUntil, new Date(now));
    if (days <= 5) warning = days <= 0 ? 'Vence hoje — renovar' : days === 1 ? 'Vence amanhã — renovar' : `Vence em ${days} dias — renovar`;
  }
  if (membership.credits > 0) {
    const pack = billing.payments.find(payment => payment.status === 'paid' && payment.kind === 'credits' && (payment.creditsLeft ?? 0) > 0 && (!payment.expiresAt || Date.parse(payment.expiresAt) > now));
    // Only classes received from someone else: say whose they are; there is no pack of their own to renew.
    const from = pack ? undefined : membership.shared?.received.find(item => item.left > 0);
    const first = endingFirst(billing, now); // Two dates: only these classes end on the first one.
    parts.push(first ? `${creditsLabel(membership.credits)} · ${first} ${first === 1 ? 'vence' : 'vencem'} em ${dayMonthOnly(membership.creditsExpireAt!)}` : `${pack?.planName ?? (from ? `Aulas de ${from.studentName}` : 'Pacote')} · ${creditsLabel(membership.credits)}${membership.creditsExpireAt ? ` · até ${dayMonthOnly(membership.creditsExpireAt)}` : ''}`);
    const days = membership.creditsExpireAt ? calendarDaysUntil(membership.creditsExpireAt, new Date(now)) : Infinity;
    const when = days <= 0 ? 'hoje' : days === 1 ? 'amanhã' : `em ${days} dias`;
    // A single class is always "the last one": only its date matters, and there is nothing to renew yet.
    if (!membership.validUntil) warning = first ? (days <= 5 ? `${first} ${first === 1 ? 'aula vence' : 'aulas vencem'} ${when}` : '') : from || (membership.credits <= 1 && pack?.classCredits === 1) ? (days <= 5 ? membership.credits === 1 ? `Sua aula vence ${when}` : `Suas aulas vencem ${when}` : '')
      : membership.credits <= 1 ? `Resta ${membership.credits} aula — renovar` : days <= 5 ? `Suas aulas vencem ${when} — renovar` : '';
  }
  if (membership.pausedUntil && Date.parse(membership.pausedUntil) > now) warning = `Reservas pausadas até ${dayMonthOnly(membership.pausedUntil)}`;
  return { label: parts.join(' + '), warning };
}
function PlanStatusLine({ billing }: { billing: StudentBillingDTO }) {
  const status = planStatus(billing); const pending = billing.membership.pending;
  return <Link href="/aluno/planos" className={`${styles.planLine} ${status.warning ? styles.planLineWarning : ''}`} prefetch={true}>
    <Icon name="card" size={18} />
    <span>{status.label}{pending ? ' · falta pagar o novo plano' : ''}</span>
    <strong>{status.warning || 'Planos'}<Icon name="chevron-right" size={16} /></strong>
  </Link>;
}

// Automatic Pix (Asaas): one code per order; the webhook frees the plan. 'loading' until we
// know which code to show (never swap a code the student may have copied); null = manual Pix,
// decided by the server and kept for the whole order; 'failed' = no answer: try again.
type AutoPix = { code: string | 'loading' | 'failed' | null; retry: () => void };
function useAutoPix(pending: PaymentDTO | null | undefined, manualAvailable: boolean, config: { data?: AsaasConfigDTO; error?: unknown; reload: () => void }): AutoPix {
  const privateApi = usePrivateApi(); const verified = useActorUsable();
  const [result, setResult] = useState<{ id: string; payload: string | 'failed' | null } | null>(null); const asked = useRef<string | null>(null);
  const manual = !!pending?.manualPix && manualAvailable; const enabled = !manual && (config.data?.pixAuto ?? false); const id = pending?.id; const known = pending?.checkoutLinks?.pix;
  useEffect(() => {
    if (!enabled || !verified || !id || known || asked.current === id) return;
    asked.current = id;
    privateApi.request<AsaasPixDTO>('me/billing/asaas-pix', { method: 'POST', body: {} }).then(({ payload }) => setResult({ id, payload }), () => setResult({ id, payload: 'failed' }));
  }, [enabled, verified, id, known, privateApi, result]);
  const retry = () => { if (!config.data) { config.reload(); return; } asked.current = null; setResult(null); };
  if (!id || manual) return { code: null, retry };
  if (!config.data) return { code: config.error === undefined ? 'loading' : 'failed', retry };
  if (!enabled) return { code: null, retry };
  // The answer of this visit wins, so a code on the screen never changes under the student.
  return { code: result?.id === id && result.payload !== 'failed' ? result.payload : known ?? (result?.id === id ? 'failed' : 'loading'), retry };
}

function PixCheckout({ payment, pix, auto, onRetry, onCancel, busy }: { payment: PaymentDTO; pix: PixDTO; auto: AutoPix['code']; onRetry: () => void; onCancel: () => void; busy: boolean }) {
  const automatic = !!auto && auto !== 'loading' && auto !== 'failed';
  const payload = automatic ? auto : auto === 'failed' ? null : pix.available ? pixPayload({ key: pix.key!, name: pix.name!, city: pix.city!, amountCents: payment.amountCents, txid: payment.reference }) : null;
  const [qr, setQr] = useState<string>(); const [copied, setCopied] = useState(false); const [copyFailed, setCopyFailed] = useState(false);
  const receipt = studioWhatsappLink(`Olá! Paguei o Pix ${payment.reference} do plano ${payment.planName}.`);
  // The QR is for paying from another device: open on computers, folded on phones.
  const [showQr, setShowQr] = useState(false);
  useEffect(() => { if (window.matchMedia('(min-width: 768px) and (pointer: fine)').matches) setShowQr(true); }, []);
  useEffect(() => {
    if (!payload || !showQr) return; let alive = true;
    // Loaded on demand: the QR encoder is only needed on this panel.
    import('qrcode').then(QR => QR.toDataURL(payload, { margin: 1, width: 280, errorCorrectionLevel: 'M', color: { dark: '#141715', light: '#ffffff' } })).then(url => { if (alive) setQr(url); }).catch(() => { if (alive) setQr(undefined); });
    return () => { alive = false; };
  }, [payload, showQr]);
  async function copy() {
    if (!payload) return;
    try { await navigator.clipboard.writeText(payload); setCopied(true); setCopyFailed(false); setTimeout(() => setCopied(false), 2500); }
    catch { setCopied(false); setCopyFailed(true); setShowQr(true); }
  }
  return <section className={styles.checkout} aria-labelledby="pix-title">
    <div className={styles.checkoutHead}><div><h2 id="pix-title">Pague com Pix</h2><p>{payment.planName} · {planSummary(payment)}</p></div><div className={styles.amountBox}>{payment.listPriceCents > payment.amountCents && <s className={styles.listPrice}>{formatCents(payment.listPriceCents)}</s>}<strong className={styles.amount}>{formatCents(payment.amountCents)}</strong></div></div>
    {auto === 'loading' ? <Loading label="Gerando seu código Pix…" /> : auto === 'failed' ? <><Notice tone="warning">Não conseguimos gerar seu código Pix agora. Seu pedido continua guardado.</Notice><div className="actions"><Button actorExempt onClick={onRetry}><Icon name="refresh" />Tentar de novo</Button></div></> : !payload ? <Notice tone="warning">O Pix do Studio não está configurado no momento. Seu pedido continua registrado; tente novamente mais tarde.</Notice> : <div className={styles.checkoutSteps}>
      <Button actorExempt className={`full ${styles.copyButton}`} onClick={copy}><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Código copiado' : 'Copiar código Pix'}</Button>
      <p className={`hint ${styles.copyStatus}`} role="status">{copied ? 'Pronto! Agora cole o código no app do seu banco.' : copyFailed ? 'Não foi possível copiar. Toque no código abaixo, selecione tudo e copie.' : ''}</p>
      <ol>
        <li>Toque em <strong>Copiar código Pix</strong>.</li>
        <li>No app do seu banco, escolha <strong>Pix → Pix Copia e Cola</strong> e cole o código.</li>
        <li>{automatic ? <>Confira o valor de <strong>{formatCents(payment.amountCents)}</strong></> : <>Confira o recebedor, <strong>{pix.name}</strong>, e o valor de <strong>{formatCents(payment.amountCents)}</strong></>}, e confirme.</li>
        <li>{automatic ? <>Pronto! Seu plano é <strong>liberado sozinho</strong> em instantes, sem enviar comprovante.</> : <>O Studio confere o Pix e libera seu plano. Você verá <strong>“Plano ativo”</strong> nesta tela.</>}</li>
      </ol>
      {automatic && <p className={`hint ${styles.waiting}`} role="status">Aguardando o pagamento. Esta tela se atualiza sozinha.</p>}
      {!automatic && receipt && <a className={`button secondary full ${styles.receiptButton}`} href={receipt} target="_blank" rel="noopener noreferrer"><Icon name="message" />Enviar comprovante pelo WhatsApp</a>}
      {!automatic && <p className="hint">O código <span className="number">{payment.reference}</span> aparece na descrição do Pix e ajuda o Studio a achar seu pagamento.</p>}
      <details className={styles.qrDetails} open={showQr} onToggle={event => setShowQr(event.currentTarget.open)}>
        <summary>{showQr ? 'Esconder QR Code' : 'Mostrar QR Code (para pagar por outro aparelho)'}</summary>
        <div className={styles.checkoutBody}>
          <div className={styles.qr}>{qr ? (
            // A locally generated data: URL; next/image cannot optimize it.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt={`QR Code Pix de ${formatCents(payment.amountCents)}${automatic ? '' : ` para ${pix.name}`}`} width={240} height={240} />
          ) : <Loading label="Gerando QR Code…" />}</div>
          <div className={styles.codeBox}>
            <p className="hint">No outro aparelho, abra o app do banco e escolha <strong>Pix → Ler QR Code</strong>.</p>
            <label className="label" htmlFor="pix-code">Pix copia e cola</label>
            <textarea id="pix-code" className={styles.pixCode} readOnly value={payload} rows={4} onFocus={event => event.currentTarget.select()} />
          </div>
        </div>
      </details>
    </div>}
    {/* Outside the Pix block: the order can be cancelled even if Pix is not configured. */}
    {auto !== 'loading' && <div className="actions"><Button className="quiet" busy={busy} onClick={onCancel}>Cancelar pedido</Button></div>}
  </section>;
}

const companies = { asaas: 'Asaas', mercadopago: 'Mercado Pago' };
// Boleto ou cartão: opens the payment page of this order, on Asaas or Mercado Pago (the student
// types their own data there). Shown under the Pix panel only when one of them is on.
function AsaasOptions({ payment, config }: { payment: PaymentDTO; config: AsaasConfigDTO }) {
  const privateApi = usePrivateApi();
  const [busy, setBusy] = useState<'boleto' | 'card' | null>(null); const [error, setError] = useState<unknown>();
  async function open(method: 'boleto' | 'card') {
    if (busy) return; setBusy(method); setError(undefined);
    try { const { url } = await privateApi.request<AsaasCheckoutDTO>('me/billing/asaas-checkout', { method: 'POST', body: { planId: payment.planId, method } }); window.location.assign(url); }
    catch (caught) { setError(caught); setBusy(null); }
  }
  const installments = cardInstallments(payment.amountCents, config.cardMaxInstallments); const company = companies[config.provider ?? 'asaas'];
  return <section className={styles.checkout} aria-labelledby="asaas-title">
    <div className={styles.checkoutHead}><div><h2 id="asaas-title">Prefere boleto ou cartão?</h2><p>Você paga na página segura do {company} e o plano é liberado automaticamente.</p></div></div>
    <div className={`actions ${styles.payOptions}`}>
      <Button className="secondary" busy={busy === 'boleto'} disabled={!!busy} onClick={() => open('boleto')}>Pagar com boleto</Button>
      <Button className="secondary" busy={busy === 'card'} disabled={!!busy} onClick={() => open('card')}>{installments > 1 ? `Pagar com cartão (até ${installments}x)` : 'Pagar com cartão'}</Button>
    </div>
    <p className="hint">Cartão: liberado em instantes. Boleto: liberado quando o banco compensar, em 1 a 3 dias úteis.{config.provider === 'mercadopago' && installments > 1 ? ' No parcelado pode haver juros: o Mercado Pago mostra o total antes de você confirmar.' : ''} Seus dados de pagamento ficam só com o {company}.</p>
    {error !== undefined && <ErrorState error={error} />}
  </section>;
}

export function StudentPlans() {
  const privateApi = usePrivateApi();
  const resource = useResource<StudentBillingDTO>('me/billing');
  const asaas = useResource<AsaasConfigDTO>('me/billing/asaas');
  // Back from the payment page: sent there, or left without paying (refused card, "voltar").
  const [returned, setReturned] = useState<keyof typeof companies | 'nao-concluido' | null>(null);
  useEffect(() => { const from = new URLSearchParams(window.location.search).get('pagamento'); if (from === 'asaas' || from === 'mercadopago' || from === 'nao-concluido') setReturned(from); }, []);
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<unknown>(); const [confirmPlan, setConfirmPlan] = useState<PlanDTO | null>(null);
  const [justCreated, setJustCreated] = useState(false); const [confirmCancel, setConfirmCancel] = useState(false); const [showPlans, setShowPlans] = useState(false);
  const ready = useSettled(resource, asaas);
  const data = resource.data; const { reload } = resource;
  const { code: auto, retry: retryPix } = useAutoPix(data?.membership.pending, data?.pix.available ?? false, asaas); const waiting = !!auto && auto !== 'loading' && auto !== 'failed';
  // The webhook frees the plan: look for it while the order is open and the screen is visible.
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { if (document.visibilityState === 'visible') reload(); }, 5000);
    return () => clearInterval(timer);
  }, [waiting, reload]);
  // The order this visit was waiting for has just been paid: say so at the top.
  const awaited = useRef<string | null>(null); const [paidPlan, setPaidPlan] = useState<string | null>(null);
  useEffect(() => {
    if (!data) return;
    const open = data.membership.pending?.id ?? null; const paid = awaited.current && awaited.current !== open ? data.payments.find(payment => payment.id === awaited.current && payment.status === 'paid') : undefined;
    if (paid) { setPaidPlan(paid.planName); window.scrollTo({ top: 0 }); } else if (open) setPaidPlan(null);
    awaited.current = open;
  }, [data]);
  // The plan buttons sit below the Pix panel: bring the new order into view.
  const pendingId = data?.membership.pending?.id;
  useEffect(() => {
    if (!justCreated || !pendingId) return;
    setJustCreated(false);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.getElementById('pix-title')?.closest('section')?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
  }, [justCreated, pendingId]);
  async function checkout(plan: PlanDTO) {
    setBusy(plan.id); setError(undefined);
    try { await privateApi.request<PaymentDTO>('me/billing/checkout', { method: 'POST', body: { planId: plan.id } }); setConfirmPlan(null); setShowPlans(false); setJustCreated(true); resource.reload(); }
    catch (error) { setError(error); resource.reload(); } finally { setBusy(null); }
  }
  async function cancel(payment: PaymentDTO) {
    setBusy(payment.id); setError(undefined);
    try { await privateApi.request(`me/billing/payments/${payment.id}/cancel`, { method: 'POST', body: {} }); setShowPlans(false); resource.reload(); }
    catch (error) { setError(error); resource.reload(); } finally { setBusy(null); setConfirmCancel(false); }
  }
  if (!data || !ready) return <><PageHeading title="Planos" description="Escolha um plano, pague com Pix e reserve suas aulas." />{resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading label="Carregando planos…" />}</>;
  const { membership, pix } = data; const pending = membership.pending; const ending = endingFirst(data);
  const canPay = pix.available || !!asaas.data?.pixAuto; const changing = !!confirmPlan && !!pending;
  return <>
    <PageHeading title="Planos" description="Escolha um plano, pague com Pix e reserve suas aulas." />
    {resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}
    {error !== undefined && !changing && <ErrorState error={error} />}
    {paidPlan && <Notice tone="success"><strong>Pagamento confirmado!</strong> Seu plano {paidPlan} já está ativo. <Link href="/aluno/agenda">Reservar uma aula</Link></Notice>}
    <section className={`${styles.current} ${membership.status === 'active' ? styles.currentActive : ''}`} aria-label="Seu plano atual">
      <span className={styles.currentLabel}>{membership.status === 'active' ? <><Icon name="check" size={14} />Plano ativo</> : 'Seu plano'}</span>
      {membership.status !== 'active' ? pending ? <>
        <h2 className={styles.pendingTitle}>Falta pagar: {pending.planName}, {formatCents(pending.amountCents)}</h2>
        <p>{waiting ? 'Use o Pix abaixo. Assim que o pagamento cair, seu plano é liberado sozinho.' : asaas.data?.enabled ? 'Use o Pix abaixo ou, mais embaixo, boleto ou cartão. Se já pagou, é só aguardar a confirmação: seu plano fica ativo aqui.' : auto ? 'Use o Pix abaixo. Se já pagou, é só aguardar a confirmação: seu plano fica ativo aqui.' : 'Use o código Pix abaixo. Se já pagou, é só aguardar o Studio conferir: seu plano fica ativo aqui.'}</p>
      </> : <>
        <h2>{usedUp(membership) ? 'Suas aulas acabaram' : membership.status === 'expired' ? 'Plano vencido' : 'Nenhum plano ativo'}</h2>
        <p>{usedUp(membership) ? `Você já usou${membership.shared?.given.length ? ' ou enviou' : ''} todas as suas aulas. Escolha um plano para continuar.` : membership.status === 'expired' ? `Seu último plano venceu em ${dateOnly(membership.lastExpiredAt!)}.` : 'Escolha um dos planos abaixo para começar.'}</p>
      </> : <>
        {membership.validUntil && <><h2>{membership.planName}</h2><p>Aulas ilimitadas até {dateOnly(membership.validUntil)}.{membership.bookUntilPreviousDay ? ' Reserve até o dia anterior de cada aula.' : ''} Se pagar antes de vencer, você não perde dias.</p></>}
        {membership.pausedUntil && <Notice tone="warning">{pausedText(membership.pausedUntil)} As aulas que você já reservou continuam valendo. <Link href="/regras#falta-mensal">Ver a regra</Link></Notice>}
        {membership.credits > 0 && <div className={styles.credits}><strong>{membership.credits}</strong><span>{membership.credits === 1 ? 'aula restante' : membership.shared?.received.length ? 'aulas restantes' : ending ? 'aulas restantes' : 'aulas restantes no pacote'}{ending ? `: ${ending} ${ending === 1 ? 'vence' : 'vencem'} em ${dateOnly(membership.creditsExpireAt!)} e ${membership.credits - ending === 1 ? 'a outra' : 'as outras'}, depois` : membership.creditsExpireAt ? `, para usar até ${dateOnly(membership.creditsExpireAt)}` : ''}. Cancelar uma reserva no prazo devolve a aula.</span></div>}
        <ReceivedClasses shared={membership.shared} />
      </>}
      {membership.status === 'active' && pending && <p className={styles.pendingTitle}>Falta pagar: {pending.planName}, {formatCents(pending.amountCents)}</p>}
      {data.requirePlan && membership.status !== 'active' && !pending && <Notice tone="warning">Para reservar aulas, você precisa de um plano ativo.</Notice>}
    </section>
    {returned === 'nao-concluido' && pending && <Notice tone="warning">O pagamento não foi concluído. Seu pedido continua guardado: tente de novo ou pague com Pix.</Notice>}
    {returned && returned !== 'nao-concluido' && pending && <Notice tone="success">Pagamento enviado ao {companies[returned]}. Cartão é liberado em instantes; boleto, quando o banco compensar (1 a 3 dias úteis). Esta tela mostra “Plano ativo” assim que confirmar.</Notice>}
    {pending && <PixCheckout key={pending.id} payment={pending} pix={pix} auto={auto} onRetry={retryPix} busy={busy === pending.id} onCancel={() => setConfirmCancel(true)} />}
    {auto !== 'loading' && <>{pending && asaas.data?.enabled && <AsaasOptions payment={pending} config={asaas.data} />}
    <ShareClasses billing={data} reload={reload} />
    <section style={{ marginTop: 36 }}>
      {pending && !showPlans ? <Button className="secondary full" actorExempt aria-expanded={false} onClick={() => setShowPlans(true)}>Quero trocar de plano</Button> : <>
      <div className={product.sectionHeading}><h2>{pending ? 'Trocar de plano' : 'Planos disponíveis'}</h2></div>
      {!canPay && data.plans.length > 0 && <Notice tone="warning">Os pagamentos pelo app estão fora do ar no momento. Tente mais tarde ou fale com o Studio.</Notice>}
      {data.plans.length === 0 ? <Empty icon="card" title="Nenhum plano disponível no momento.">Os planos e valores estão sendo definidos pelo Studio.</Empty> :
        <div className={styles.planGrid}>{data.plans.map(plan => <article key={plan.id} className={`${styles.plan} ${pending?.planId === plan.id ? styles.planSelected : ''}`}>
          {plan.firstPurchase ? <span className={styles.promoTag}>Primeira compra · {plan.firstPurchasePercent}% off</span> : plan.onPromo && <span className={styles.promoTag}>Lançamento{plan.promoEndsAt ? ` · até ${dateOnly(plan.promoEndsAt)}` : ''}</span>}
          <h3>{plan.name}</h3>
          {plan.onPromo && <s className={styles.listPrice}>{formatCents(plan.priceCents)}</s>}
          <p className={styles.price}>{formatCents(plan.effectivePriceCents)}</p>
          {plan.kind === 'credits' && plan.classCredits && plan.classCredits > 1 && plan.effectivePriceCents ? <p className={styles.perClass}>{formatCents(Math.round(plan.effectivePriceCents / plan.classCredits))} por aula</p> : null}
          {plan.firstPurchase && <p className={styles.perClass}>O desconto vale uma vez só.</p>}
          <p className={styles.duration}>{planSummary(plan)}</p>
          {plan.description && <p className={styles.description}>{plan.description}</p>}
          {pending?.planId === plan.id ? <span className="badge warning">Falta pagar</span> :
            <Button className={pending ? 'secondary' : ''} disabled={!canPay || !!busy} busy={busy === plan.id} onClick={() => { if (!pending) { checkout(plan); return; } setError(undefined); setConfirmPlan(plan); }}>{pending ? 'Trocar para este' : 'Escolher plano'}</Button>}
        </article>)}</div>}</>}
    </section>
    {(data.payments as PaymentV2[]).some(payment => payment.status !== 'pending') && <section style={{ marginTop: 40 }}>
      <div className={product.sectionHeading}><h2>Histórico de pagamentos</h2></div>
      <div className={product.catalogRows}>{(data.payments as PaymentV2[]).filter(payment => payment.status !== 'pending').map(payment => <article key={payment.id} className={product.catalogRow}><div><h2>{payment.planName}</h2><p>{formatCents(payment.amountCents)} · pedido em {dateOnly(payment.createdAt)}{payment.status === 'paid' && payment.expiresAt ? ` · válido de ${dateOnly(payment.startsAt!)} a ${dateOnly(payment.expiresAt)}` : ''}</p>{payment.status === 'paid' && payment.kind === 'credits' && <p>{payment.creditsLeft} de {payment.classCredits} {payment.classCredits === 1 ? 'aula restante' : 'aulas restantes'}{Date.parse(payment.expiresAt!) <= Date.now() ? payment.classCredits === 1 ? ' · vencida' : ' · pacote vencido' : ''}{payment.creditsShared ? ` · ${payment.creditsShared} com outras pessoas` : ''}</p>}</div><div className="actions"><PaymentBadge status={payment.status} /></div></article>)}</div>
    </section>}</>}
    {confirmCancel && pending && <Modal title="Cancelar este pedido?" onClose={() => setConfirmCancel(false)} busy={!!busy}><p>{pending.planName}, {formatCents(pending.amountCents)}.</p><Notice tone="warning"><strong>Já pagou este Pix? Não cancele.</strong> Aguarde a confirmação ou fale com o Studio.</Notice><div className="actions"><Button className="danger" busy={busy === pending.id} onClick={() => cancel(pending)}>Sim, cancelar pedido</Button><Button className="secondary" disabled={!!busy} onClick={() => setConfirmCancel(false)}>Não, manter pedido</Button></div></Modal>}
    {confirmPlan && pending && <Modal title={`Trocar para ${confirmPlan.name}?`} onClose={() => { setConfirmPlan(null); setError(undefined); }} busy={!!busy}><p>O pedido em aberto de {pending.planName} ({formatCents(pending.amountCents)}) será cancelado e um novo código Pix de {formatCents(confirmPlan.effectivePriceCents)} será gerado. <strong>Se você já pagou o pedido anterior, não troque:</strong> aguarde a confirmação.</p>{error !== undefined && <ErrorState error={error} />}<div className="actions"><Button busy={busy === confirmPlan.id} onClick={() => checkout(confirmPlan)}>Trocar de plano</Button><Button className="secondary" disabled={!!busy} onClick={() => { setConfirmPlan(null); setError(undefined); }}>Manter pedido atual</Button></div></Modal>}
  </>;
}

/* ---------- Admin ---------- */

type Filter = 'all' | 'active' | 'pending' | 'expired' | 'none';
const filters: [Filter, string][] = [['all', 'Todos'], ['pending', 'Aguardando'], ['active', 'Em dia'], ['expired', 'Vencidos'], ['none', 'Sem plano']];
const matches = (row: StudentMembershipDTO, filter: Filter) => filter === 'all' || (filter === 'pending' ? !!row.membership.pending : row.membership.status === filter);

function DecisionDialog({ payment, studentName, onClose, onDone }: { payment: PaymentDTO; studentName: string; onClose: () => void; onDone: (message: string) => void }) {
  const privateApi = usePrivateApi(); const [busy, setBusy] = useState<'confirm' | 'reject' | null>(null); const [error, setError] = useState<unknown>(); const [confirmReject, setConfirmReject] = useState(false);
  async function decide(kind: 'confirm' | 'reject') {
    setBusy(kind); setError(undefined);
    try { await privateApi.request(`admin/payments/${payment.id}/${kind}`, { method: 'POST', body: {}, version: payment.version }); onDone(kind === 'confirm' ? `Pagamento de ${studentName} confirmado. O plano já está ativo.` : `Pagamento de ${studentName} recusado.`); }
    catch (error) { setError(error); revalidateStudio(); } finally { setBusy(null); }
  }
  return <Modal title={`Pagamento de ${studentName}`} onClose={onClose} busy={!!busy}>
    <dl className={product.details}><div><dt>Plano</dt><dd>{payment.planName} · {planSummary(payment)}</dd></div><div><dt>Valor</dt><dd>{formatCents(payment.amountCents)}{payment.amountCents < payment.listPriceCents ? ` (com desconto; preço normal ${formatCents(payment.listPriceCents)})` : ''}</dd></div><div><dt>Código do Pix</dt><dd className="number">{payment.reference}</dd></div><div><dt>Pedido em</dt><dd>{dateOnly(payment.createdAt)}</dd></div></dl>
    <Notice tone="warning">Só confirme depois de ver no extrato que o Pix de <strong>{formatCents(payment.amountCents)}</strong> caiu na conta. O código acima costuma aparecer na descrição do Pix recebido.</Notice>
    {error !== undefined && <ErrorState error={error} />}
    {confirmReject ? <>
      <Notice tone="danger" alert>Recusar o pedido de {studentName}? {studentName} verá “Recusado” e precisará gerar outro Pix.</Notice>
      <div className="actions"><Button className="danger" busy={busy === 'reject'} disabled={!!busy} onClick={() => decide('reject')}>Sim, recusar pedido</Button><Button className="secondary" disabled={!!busy} onClick={() => setConfirmReject(false)}>Não recusar</Button></div>
    </> : <div className="actions"><Button busy={busy === 'confirm'} disabled={!!busy || (error instanceof RequestError && error.code === 'PAYMENT_NOT_PENDING')} onClick={() => decide('confirm')}><Icon name="check" />Confirmar pagamento</Button><Button className="danger" disabled={!!busy} onClick={() => setConfirmReject(true)}>Recusar</Button><Button className="secondary" disabled={!!busy} onClick={onClose}>Voltar</Button></div>}
  </Modal>;
}

function MembershipsPanel({ onDecide }: { onDecide: (payment: PaymentDTO, name: string) => void }) {
  const rows = useResource<StudentMembershipDTO[]>('admin/memberships');
  const [filter, setFilter] = useState<Filter>('pending'); const [search, setSearch] = useState('');
  const list = (rows.data ?? []).filter(row => !row.archivedAt);
  const counts = Object.fromEntries(filters.map(([key]) => [key, list.filter(row => matches(row, key)).length])) as Record<Filter, number>;
  const term = plainText(search);
  const visible = list.filter(row => matches(row, filter) && plainText(row.fullName).includes(term));
  if (!rows.data) return rows.error !== undefined ? <ErrorState error={rows.error} retry={rows.reload} /> : <Loading label="Carregando alunos…" />;
  return <>
    <div className={`${product.summaryStrip} ${styles.desktopOnly}`}><div><strong>{counts.active}</strong><span>Alunos em dia</span></div><div><strong>{counts.pending}</strong><span>Aguardando confirmação</span></div><div><strong>{counts.expired + counts.none}</strong><span>Vencidos ou sem plano</span></div></div>
    <div className={styles.filterBar} role="group" aria-label="Filtrar alunos por situação">{filters.map(([key, label]) => <button key={key} type="button" className={styles.chip} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}<span>{counts[key]}</span></button>)}</div>
    <div className={product.catalogToolbar}><Field label="Buscar aluno" type="search" maxLength={120} value={search} onChange={event => setSearch(event.target.value)} /><Button className="secondary" onClick={rows.reload}><Icon name="refresh" />Atualizar</Button></div>
    {visible.length === 0 ? <Empty icon="card" title={filter === 'pending' ? 'Nenhum pagamento aguardando confirmação.' : 'Nenhum aluno neste filtro.'}>{term ? 'Experimente outro nome.' : 'Escolha outro filtro para ver mais alunos.'}</Empty> :
      <div className={product.catalogRows}>{visible.map(row => <article key={row.studentId} className={product.catalogRow}><div><h2>{row.fullName}</h2><p><MembershipBadge membership={row.membership} /></p>{row.membership.pending && <p>Pedido: {row.membership.pending.planName} · {formatCents(row.membership.pending.amountCents)} · <span className="number">{row.membership.pending.reference}</span></p>}</div>{row.membership.pending && <div className="actions"><Button onClick={() => onDecide(row.membership.pending!, row.fullName)}>Conferir pagamento</Button></div>}</article>)}</div>}
  </>;
}

function PaymentsPanel({ onDecide, onVoid }: { onDecide: (payment: PaymentDTO, name: string) => void; onVoid: (payment: AdminPaymentV2) => void }) {
  const [status, setStatus] = useState<'' | PaymentStatusV2>(''); const [offset, setOffset] = useState(0);
  const list = useResource<PageResult<AdminPaymentV2>>(`admin/payments?limit=20&offset=${offset}${status ? `&status=${status}` : ''}`);
  return <>
    <div className={product.catalogToolbar}><div className="field"><label htmlFor="payment-status">Situação</label><select id="payment-status" value={status} onChange={event => { setStatus(event.target.value as typeof status); setOffset(0); }}><option value="">Todas</option>{Object.entries(paymentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div><Button className="secondary" onClick={list.reload}><Icon name="refresh" />Atualizar</Button></div>
    {list.loading && !list.data && <Loading label="Carregando pagamentos…" />}
    {list.error !== undefined ? <ErrorState error={list.error} retry={list.reload} /> : list.data && !list.data.items.length ? <Empty icon="card" title="Nenhum pagamento neste filtro." /> :
      <div className={product.catalogRows}>{list.data?.items.map(item => <article key={item.id} className={`${product.catalogRow} ${item.status === 'voided' ? v2.voided : ''}`}><div><PaymentBadge status={item.status} /><h2 style={{ marginTop: 8 }}>{item.studentName}</h2><p>{item.planName} · {formatCents(item.amountCents)} · {item.method && item.method !== 'pix' ? 'lançado' : 'pedido'} em {dateOnly(item.createdAt)}</p><p><span className="number">{item.reference}</span>{item.status === 'paid' && item.expiresAt ? ` · válido até ${dateOnly(item.expiresAt)}` : ''}</p><PaymentExtraLine payment={item} /></div>{item.status === 'pending' && <div className="actions"><Button onClick={() => onDecide(item as PaymentDTO, item.studentName)}>Conferir pagamento</Button></div>}{item.status === 'paid' && <div className="actions"><Button className="quiet" aria-label={`Desfazer pagamento de ${item.studentName}`} onClick={() => onVoid(item)}>Desfazer</Button></div>}</article>)}</div>}
    {list.data && <Pager offset={offset} count={list.data.items.length} limit={20} onChange={setOffset} />}
  </>;
}

const toReais = (cents: number | null) => cents == null ? '' : (cents / 100).toFixed(2).replace('.', ',');
function parseReais(value: string): number | null | undefined {
  const clean = value.trim().replace(/^R\$\s*/i, '');
  if (!clean) return null;
  if (!/^\d{1,6}([.,]\d{1,2})?$/.test(clean.replace(/\.(?=\d{3}(\D|$))/g, ''))) return undefined;
  return Math.round(Number(clean.replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')) * 100);
}

// `firstPurchase`: the database already knows this discount (migration 202612290001).
function PlanEditor({ plan, firstPurchase, onClose, onSaved }: { plan: PlanDTO | 'new'; firstPurchase: boolean; onClose: () => void; onSaved: () => void }) {
  const privateApi = usePrivateApi(); const current = plan === 'new' ? null : plan;
  const [values, setValues] = useState({
    name: current?.name ?? '', description: current?.description ?? '', kind: current?.kind ?? 'credits' as PlanKind, classCredits: String(current?.classCredits ?? 5),
    price: toReais(current?.priceCents ?? null), promoPrice: toReais(current?.promoPriceCents ?? null), promoEnds: current?.promoEndsAt ? dateInZone(current.promoEndsAt, STUDIO_TIMEZONE) : '',
    durationDays: String(current?.durationDays ?? 30), bookUntilPreviousDay: current?.bookUntilPreviousDay ?? false, active: current?.active ?? false,
    firstPercent: String(current?.firstPurchasePercent ?? ''),
  });
  const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  useUnsavedChanges(true);
  const credits = values.kind === 'credits';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const priceCents = parseReais(values.price); const promoPriceCents = parseReais(values.promoPrice);
    const promoEnds = !values.promoEnds || isStudioDay(values.promoEnds) ? values.promoEnds : null;
    const input = {
      name: values.name, description: values.description.trim() || null, kind: values.kind,
      classCredits: credits ? Number(values.classCredits) : null, priceCents: priceCents ?? null,
      promoPriceCents: promoPriceCents ?? null, promoEndsAt: promoEnds && promoPriceCents ? new Date(Date.parse(studioRange(promoEnds).to) - 1000).toISOString() : null,
      durationDays: Number(values.durationDays), bookUntilPreviousDay: !credits && values.bookUntilPreviousDay, active: values.active,
      ...(firstPurchase ? { firstPurchasePercent: values.firstPercent.trim() ? Number(values.firstPercent) : null } : {}),
    };
    const parsed = (current ? planUpdate : planCreate).safeParse(input);
    const failures: Record<string, string> = {};
    if (priceCents === undefined) failures.priceCents = 'Use o formato 150,00.';
    if (promoPriceCents === undefined) failures.promoPriceCents = 'Use o formato 139,95.';
    if (promoEnds === null) failures.promoEndsAt = 'Informe uma data válida.';
    if (!parsed.success) for (const issue of parsed.error.issues) failures[String(issue.path[0] ?? 'name')] ??= issue.message.length > 25 ? issue.message : 'Confira este campo.';
    if (failures.firstPurchasePercent) failures.firstPurchasePercent = 'Use um número inteiro de 1 a 90.';
    setErrors(failures); if (Object.keys(failures).length || !parsed.success) { focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try { await privateApi.request(current ? `admin/plans/${current.id}` : 'admin/plans', { method: current ? 'PATCH' : 'POST', body: parsed.data, version: current?.version }); onSaved(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  return <Modal title={current ? `Editar ${current.name}` : 'Novo plano'} onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit} noValidate>
    <Field label="Nome do plano" required maxLength={60} value={values.name} onChange={event => setValues({ ...values, name: event.target.value })} error={errors.name} />
    <fieldset><legend>Tipo de plano</legend><div className={styles.kindChoice}>
      <label className="check-label"><input type="radio" name="plan-kind" checked={credits} onChange={() => setValues({ ...values, kind: 'credits' })} />Pacote de aulas</label>
      <label className="check-label"><input type="radio" name="plan-kind" checked={!credits} onChange={() => setValues({ ...values, kind: 'period' })} />Ilimitado por período</label>
    </div></fieldset>
    <div className="form-grid">
      {credits && <Field label="Quantidade de aulas" type="number" min={1} max={500} required value={values.classCredits} onChange={event => setValues({ ...values, classCredits: event.target.value })} error={errors.classCredits} />}
      <Field label={credits ? 'Validade (dias)' : 'Duração (dias)'} type="number" min={1} max={730} required value={values.durationDays} onChange={event => setValues({ ...values, durationDays: event.target.value })} error={errors.durationDays} hint={credits ? 'Prazo para usar as aulas, contado da confirmação do pagamento.' : '30 = mensal.'} />
    </div>
    {!credits && <label className="check-label"><input type="checkbox" checked={values.bookUntilPreviousDay} onChange={event => setValues({ ...values, bookUntilPreviousDay: event.target.checked })} />O aluno só reserva até o dia anterior da aula</label>}
    <Field label="Preço oficial (R$)" inputMode="decimal" placeholder="Ex.: 279,90" value={values.price} onChange={event => setValues({ ...values, price: event.target.value })} error={errors.priceCents} hint="Deixe vazio enquanto o valor não estiver definido." />
    <fieldset><legend>Promoção (opcional)</legend><div className="form-grid">
      <Field label="Preço promocional (R$)" inputMode="decimal" placeholder="Ex.: 139,95" value={values.promoPrice} onChange={event => setValues({ ...values, promoPrice: event.target.value })} error={errors.promoPriceCents} hint="O aluno vê o preço oficial riscado." />
      <Field label="Promoção vale até" type="date" value={values.promoEnds} onChange={event => setValues({ ...values, promoEnds: event.target.value })} error={errors.promoEndsAt} hint="Depois desta data volta o preço oficial. Vazio = até você remover." />
      {firstPurchase && <Field label="Desconto na primeira compra (%)" inputMode="numeric" placeholder="Ex.: 50" maxLength={3} value={values.firstPercent} onChange={event => setValues({ ...values, firstPercent: event.target.value })} error={errors.firstPurchasePercent} hint="Só para quem nunca pagou nada ao Studio, uma vez só. Vazio = sem desconto." />}
    </div></fieldset>
    <div className="field"><label htmlFor="plan-description">Descrição (opcional)</label><textarea id="plan-description" maxLength={280} rows={3} value={values.description} onChange={event => setValues({ ...values, description: event.target.value })} /></div>
    <label className="check-label"><input type="checkbox" checked={values.active} onChange={event => setValues({ ...values, active: event.target.checked })} />Disponível para os alunos contratarem</label>
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button type="submit" busy={busy}>Salvar plano</Button><Button className="secondary" disabled={busy} onClick={onClose}>Cancelar</Button></div>
    {current && <p className="hint">Alterar o preço não muda pedidos já gerados.</p>}
  </form></Modal>;
}

function SettingsPanel() {
  const privateApi = usePrivateApi(); const resource = useResource<AdminBillingDTO>('admin/billing'); const asaas = useResource<AsaasConfigDTO>('me/billing/asaas'); const ready = useSettled(resource, asaas);
  const [values, setValues] = useState<{ pixKey: string; pixName: string; pixCity: string; requirePlan: boolean } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [saved, setSaved] = useState(''); const [editor, setEditor] = useState<PlanDTO | 'new' | null>(null);
  const data = resource.data; const dirty = !!values && !!data && (values.pixKey !== (data.billing.pixKey ?? '') || values.pixName !== (data.billing.pixName ?? '') || values.pixCity !== (data.billing.pixCity ?? '') || values.requirePlan !== data.billing.requirePlan);
  useUnsavedChanges(dirty);
  // After a save (or "Recarregar") `data` is still the old snapshot until the reload answers:
  // refilling from it would put the old values back in the form.
  const [stale, setStale] = useState<AdminBillingDTO>();
  useEffect(() => { if (data && data !== stale && !values) setValues({ pixKey: data.billing.pixKey ?? '', pixName: data.billing.pixName ?? '', pixCity: data.billing.pixCity ?? '', requirePlan: data.billing.requirePlan }); }, [data, stale, values]);
  if (!data || !values || !ready) return resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading />;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || !values || !data) return;
    const parsed = billingUpdate.safeParse({ pixKey: values.pixKey.trim() || null, pixName: values.pixName.trim() || null, pixCity: values.pixCity.trim() || null, requirePlan: values.requirePlan });
    if (!parsed.success) { setErrors(Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), issue.message.length > 20 ? issue.message : 'Confira este campo.']))); focusInvalid(event.currentTarget); return; }
    setErrors({}); setBusy(true); setError(undefined); setSaved('');
    try { await privateApi.request('admin/billing', { method: 'PATCH', body: parsed.data, version: data.billing.version }); setStale(data); setValues(null); setSaved('Configurações de pagamento salvas.'); resource.reload(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  const turningOn = values.requirePlan && !data.billing.requirePlan;
  return <>
    {saved && <Notice tone="success">{saved}</Notice>}
    <div className={styles.autoPixStatus}><AutoPixStatus /></div>
    <form className={`form-stack ${styles.settingsForm}`} onSubmit={save} noValidate>
      <h2>Recebedor do Pix manual</h2>
      <p className="muted">Usado quando o Pix automático está desligado ou fora do ar. Os alunos pagam direto para esta chave. O nome e a cidade aparecem no app do banco de quem paga.</p>
      <Field label="Chave Pix" maxLength={77} value={values.pixKey} onChange={event => setValues({ ...values, pixKey: event.target.value })} error={errors.pixKey} hint="E-mail, CPF/CNPJ só com números, telefone +55DDDNÚMERO ou chave aleatória." />
      <div className="form-grid"><Field label="Nome do recebedor" maxLength={25} value={values.pixName} onChange={event => setValues({ ...values, pixName: event.target.value })} error={errors.pixName} hint="Até 25 caracteres." /><Field label="Cidade" maxLength={15} value={values.pixCity} onChange={event => setValues({ ...values, pixCity: event.target.value })} error={errors.pixCity} hint="Até 15 caracteres." /></div>
      <h2 style={{ marginTop: 16 }}>Bloqueio de reservas</h2>
      <label className="check-label"><input type="checkbox" checked={values.requirePlan} onChange={event => setValues({ ...values, requirePlan: event.target.checked })} />Exigir plano ativo para o aluno reservar aulas</label>
      <p className="hint">Reservas feitas pelo admin em nome do aluno sempre passam. Reservas já feitas não são canceladas.</p>
      {turningOn && <Notice tone="warning">Ao salvar, alunos sem plano pago deixam de conseguir reservar. Confirme antes os pagamentos dos alunos atuais.</Notice>}
      {error !== undefined && <ErrorState error={error} />}
      {error instanceof RequestError && error.code === 'VERSION_CONFLICT' && <Button className="secondary" onClick={() => { setStale(data); setValues(null); setError(undefined); resource.reload(); }}>Recarregar configurações</Button>}
      <div className="actions"><Button type="submit" busy={busy} disabled={!dirty}>Salvar configurações</Button></div>
    </form>
    <CardInstallmentsSettings asaas={asaas} />
    <section style={{ marginTop: 40 }}>
      <div className={product.sectionHeading}><h2>Planos</h2><Button onClick={() => setEditor('new')}>Adicionar plano</Button></div>
      <div className={product.catalogRows}>{data.plans.map(plan => <article key={plan.id} className={product.catalogRow}><div><h2>{plan.name}</h2><p>{plan.onPromo ? <><s>{formatCents(plan.priceCents)}</s> {formatCents(plan.effectivePriceCents)} (lançamento{plan.promoEndsAt ? ` até ${dateOnly(plan.promoEndsAt)}` : ''})</> : formatCents(plan.priceCents)} · {planSummary(plan)}</p>{plan.firstPurchasePriceCents != null && <p>Primeira compra: {formatCents(plan.firstPurchasePriceCents)} ({plan.firstPurchasePercent}% de desconto)</p>}<p><span className={`badge ${plan.active ? 'positive' : ''}`}>{plan.active ? 'Disponível para alunos' : plan.priceCents == null ? 'Rascunho · preço a definir' : 'Oculto'}</span></p>{plan.description && <p>{plan.description}</p>}</div><div className="actions"><Button className="secondary" onClick={() => setEditor(plan)}>Editar</Button></div></article>)}</div>
    </section>
    {editor && <PlanEditor plan={editor} firstPurchase={data.plans.some(plan => plan.firstPurchasePercent !== undefined)} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); setSaved('Plano salvo.'); resource.reload(); }} />}
  </>;
}

// Automatic Pix: on or off, and what is missing, in plain words.
const autoPixText: Record<Exclude<AsaasPixStatusDTO['status'], 'ready'>, string> = {
  off: 'O Asaas ainda não está conectado ao site.',
  no_webhook: 'Falta configurar o aviso de pagamento (webhook) do Asaas no site.',
  sandbox: 'O site está usando a chave de teste do Asaas. Troque pela chave da conta real.',
  no_key: 'A conta do Asaas ainda não tem uma chave Pix ativa. Crie uma chave aleatória no Asaas, em Pix → Minhas chaves.',
  unavailable: 'O Asaas não respondeu ou recusou a chave de acesso. Tente de novo em instantes; se continuar, confira a chave e as permissões de Pix.',
  no_database: 'Falta aplicar a atualização do Pix automático no banco de dados.',
};
function AutoPixStatus() {
  const { data, error, reload } = useResource<AsaasPixStatusDTO>('admin/billing/asaas-pix');
  if (!data) return error !== undefined ? <ErrorState error={error} retry={reload} /> : <Notice>Verificando o Pix automático…</Notice>;
  return data.status === 'ready' ? <Notice tone="success"><strong>Pix automático ligado.</strong> O plano é liberado sozinho quando o Pix cai no Asaas.</Notice>
    : <Notice tone="warning"><strong>Pix automático desligado.</strong> {autoPixText[data.status]} Enquanto isso, você confirma cada Pix.</Notice>;
}

// Boleto and card on Mercado Pago: who sees them, and what is missing. Nothing while it was never connected.
const mercadoPagoText: Record<Exclude<MercadoPagoStatusDTO['status'], 'off'>, { ok?: boolean; title: string; text: string }> = {
  bad_key: { title: 'Mercado Pago com problema.', text: 'A chave de acesso colada no site não parece completa. Copie de novo o Access Token de produção.' },
  no_webhook: { title: 'Mercado Pago incompleto.', text: 'Falta a assinatura secreta do aviso de pagamento (webhook) no site. Sem ela nada é mostrado aos alunos.' },
  wrong_account: { title: 'Mercado Pago com a conta errada.', text: 'O site está com a chave de uma conta de teste. Troque pela chave da conta real.' },
  unavailable: { title: 'Mercado Pago não respondeu.', text: 'Ele está fora do ar ou recusou a chave de acesso. Tente de novo em instantes; se continuar, confira a chave.' },
  hidden: { title: 'Mercado Pago conectado, mas escondido.', text: 'Ninguém vê boleto e cartão pelo Mercado Pago ainda.' },
  testing: { title: 'Mercado Pago em teste.', text: 'Só os responsáveis pelo Studio veem boleto e cartão, em Planos na área do aluno. O pagamento é de verdade.' },
  ready: { ok: true, title: 'Boleto e cartão ligados.', text: 'O aluno paga na página do Mercado Pago e o plano é liberado sozinho.' },
};
function MercadoPagoStatus() {
  const { data, error, reload } = useResource<MercadoPagoStatusDTO>('admin/billing/mercadopago');
  if (!data) return error !== undefined ? <ErrorState error={error} retry={reload} /> : null;
  if (data.status === 'off') return null;
  const { ok, title, text } = mercadoPagoText[data.status];
  return <Notice tone={ok ? 'success' : 'warning'}><strong>{title}</strong> {text}</Notice>;
}

// Boleto e cartão: maximum card installments. Boleto is always single payment.
function CardInstallmentsSettings({ asaas }: { asaas: { data?: AsaasConfigDTO; error?: unknown; reload: () => void } }) {
  const privateApi = usePrivateApi();
  const [value, setValue] = useState<number | null>(null); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [saved, setSaved] = useState('');
  const current = asaas.data?.cardMaxInstallments; const selected = value ?? current ?? 1;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return; setBusy(true); setError(undefined); setSaved('');
    try { await privateApi.request('admin/billing/installments', { method: 'PATCH', body: { cardMaxInstallments: selected } }); setSaved(selected > 1 ? `Cartão em até ${selected}x salvo.` : 'Cartão só à vista salvo.'); setValue(null); asaas.reload(); }
    catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  if (!asaas.data) return asaas.error !== undefined ? <ErrorState error={asaas.error} retry={asaas.reload} /> : null;
  return <form className={`form-stack ${styles.settingsForm}`} style={{ marginTop: 32 }} onSubmit={save} aria-labelledby="asaas-settings-title">
    <h2 id="asaas-settings-title">Boleto e cartão{asaas.data.provider ? ` (${companies[asaas.data.provider]})` : ''}</h2>
    <MercadoPagoStatus />
    {!asaas.data.enabled && <Notice tone="warning">{asaas.data.pixAuto ? 'Boleto e cartão estão desligados no site por enquanto. Os alunos pagam só com Pix.' : 'O Asaas ainda não está conectado. Os alunos só verão boleto e cartão depois disso.'}</Notice>}
    <div className="field"><label htmlFor="card-installments">Parcelamento máximo no cartão</label>
      <select id="card-installments" value={selected} onChange={event => { setValue(Number(event.target.value)); setSaved(''); }}>
        {Array.from({ length: 12 }, (_, index) => index + 1).map(n => <option key={n} value={n}>{n === 1 ? 'Só à vista' : `Até ${n}x`}</option>)}
      </select>
      <p className="hint">Vale para os próximos pagamentos. O boleto é sempre à vista. {asaas.data.provider === 'mercadopago' ? 'No parcelado, o aluno paga os juros do Mercado Pago, a não ser que você ofereça parcelamento sem juros na sua conta de lá.' : 'A taxa do Asaas no parcelado é maior que à vista.'}</p>
    </div>
    {saved && <Notice tone="success">{saved}</Notice>}
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button type="submit" busy={busy} disabled={selected === current}>Salvar parcelamento</Button></div>
  </form>;
}

// Payments that did not simply free a plan: money in twice, less than the price, refunds.
const reviewText = (item: PaymentReviewDTO) => {
  const company = companies[item.id.startsWith('mp_') ? 'mercadopago' : 'asaas']; // Where this money came in.
  const value = item.paidCents == null ? 'um pagamento' : formatCents(item.paidCents);
  if (item.outcome === 'paid_twice') return `Pagou duas vezes: entrou mais ${value} por um pedido que já estava pago. Devolva pelo ${company} ou combine com o aluno.`;
  if (item.outcome === 'amount_mismatch') return `Entrou ${value}, mas o plano custa ${formatCents(item.amountCents)}. O plano não foi liberado. Combine com o aluno ou devolva pelo ${company}.`;
  if (item.outcome === 'discount_used') return `Entrou ${value} por um pedido antigo com o desconto de primeira compra, mas o aluno já tinha usado o desconto. A aula não foi liberada. Combine com o aluno ou devolva pelo ${company}.`;
  if (item.outcome === 'not_pending') return `Entrou ${value} por um pedido que você desfez ou de um aluno com os dados apagados. O plano não foi liberado. Confira se é preciso devolver.`;
  return item.event.includes('REFUNDED') ? `O pagamento foi devolvido no ${company}, mas o plano continua ativo. Se for o caso, desfaça o pagamento em Pedidos.` : `O aluno contestou a compra no cartão. O plano continua ativo. Veja o caso no ${company}.`;
};
function PaymentReviews({ reviews }: { reviews: { data?: PaymentReviewsDTO; error?: unknown; reload: () => void } }) {
  const privateApi = usePrivateApi();
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<unknown>();
  async function resolve(item: PaymentReviewDTO) {
    if (busy) return; setBusy(item.id); setError(undefined);
    try { await privateApi.request(`admin/payments/reviews/${item.id}/resolve`, { method: 'POST', body: {} }); reviews.reload(); }
    catch (caught) { setError(caught); } finally { setBusy(null); }
  }
  const items = reviews.data?.items ?? [];
  if (!items.length) return reviews.error !== undefined ? <ErrorState error={reviews.error} retry={reviews.reload} /> : null;
  return <section className={styles.reviews} aria-labelledby="reviews-title">
    <h2 id="reviews-title"><Icon name="alert" />{items.length === 1 ? '1 pagamento para conferir' : `${items.length} pagamentos para conferir`}</h2>
    {error !== undefined && <ErrorState error={error} />}
    <div className={product.catalogRows}>{items.map(item => <article key={item.id} className={product.catalogRow}><div><h3><Link href={`/admin/alunos/${item.studentId}`}>{item.studentName}</Link></h3><p>{reviewText(item)}</p><p>{item.planName} · {dateOnly(item.receivedAt)} · <span className="number">{item.reference}</span></p></div><div className="actions"><Button className="secondary" busy={busy === item.id} disabled={!!busy} aria-label={`Já resolvi o pagamento de ${item.studentName}`} onClick={() => resolve(item)}><Icon name="check" />Já resolvi</Button></div></article>)}</div>
  </section>;
}

export function AdminPayments() {
  const [tab, setTab] = useState<'students' | 'payments' | 'settings'>('students');
  const [decision, setDecision] = useState<{ payment: PaymentDTO; name: string } | null>(null); const [success, setSuccess] = useState('');
  const [manual, setManual] = useState(false); const [voiding, setVoiding] = useState<AdminPaymentV2 | null>(null);
  // The payments to check sit above the tabs: both appear together, so no tab moves under the finger.
  const reviews = useResource<PaymentReviewsDTO>('admin/payments/reviews'); const ready = useSettled(reviews);
  const decide = (payment: PaymentDTO, name: string) => { setSuccess(''); setDecision({ payment, name }); };
  return <>
    <PageHeading title="Pagamentos" description="Veja quem pagou, quem falta pagar e os seus planos."><Button onClick={() => { setSuccess(''); setManual(true); }}><Icon name="card" />Registrar pagamento</Button></PageHeading>
    {success && <Notice tone="success">{success}</Notice>}
    {!ready ? <Loading label="Carregando pagamentos…" /> : <><PaymentReviews reviews={reviews} />
    <div className={`tabs ${styles.paymentTabs}`} role="tablist" aria-label="Seções de pagamentos">{([['students', 'Alunos'], ['payments', 'Pedidos'], ['settings', 'Planos e Pix']] as const).map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{label}</button>)}</div>
    <div role="tabpanel">{tab === 'students' ? <MembershipsPanel onDecide={decide} /> : tab === 'payments' ? <PaymentsPanel onDecide={decide} onVoid={payment => { setSuccess(''); setVoiding(payment); }} /> : <SettingsPanel />}</div></>}
    {decision && <DecisionDialog payment={decision.payment} studentName={decision.name} onClose={() => setDecision(null)} onDone={message => { setDecision(null); setSuccess(message); revalidateStudio(); }} />}
    {manual && <ManualPaymentDialog onClose={() => setManual(false)} onDone={message => { setManual(false); setSuccess(message); revalidateStudio(); }} />}
    {voiding && <VoidPaymentDialog payment={voiding} onClose={() => setVoiding(null)} onDone={message => { setVoiding(null); setSuccess(message); revalidateStudio(); }} />}
  </>;
}
