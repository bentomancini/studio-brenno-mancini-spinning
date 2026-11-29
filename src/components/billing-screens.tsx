'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { billingUpdate, planCreate, planUpdate, type AdminBillingDTO, type AdminPaymentDTO, type MembershipDTO, type PaymentDTO, type PixDTO, type PlanDTO, type StudentBillingDTO, type StudentMembershipDTO } from '@/contracts';
import { RequestError } from '@/lib/ui/api';
import { revalidateStudio, useResource, useUnsavedChanges } from '@/lib/ui/hooks';
import { formatCents, pixPayload } from '@/lib/pix';
import type { PageResult } from '@/lib/ui/types';
import { Button, Empty, ErrorState, Field, focusInvalid, Icon, Loading, Modal, Notice, PageHeading, Pager } from './ui';
import { usePrivateApi } from './private-actor';
import product from './product.module.css';
import styles from './billing.module.css';

const paymentLabels: Record<PaymentDTO['status'], string> = { pending: 'Aguardando confirmação', paid: 'Pago', rejected: 'Recusado', cancelled: 'Cancelado' };
const dateOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const durationLabel = (days: number) => days % 30 === 0 ? `${days / 30} ${days === 30 ? 'mês' : 'meses'}` : `${days} ${days === 1 ? 'dia' : 'dias'}`;

export function membershipState(membership: MembershipDTO) {
  if (membership.status === 'active') return { tone: 'positive', label: `${membership.planName ?? 'Plano'} · até ${dateOnly(membership.validUntil!)}` };
  if (membership.pending) return { tone: 'warning', label: `Aguardando pagamento · ${membership.pending.planName}` };
  if (membership.status === 'expired') return { tone: 'negative', label: `Vencido em ${dateOnly(membership.validUntil!)}` };
  return { tone: '', label: 'Sem plano' };
}
export function MembershipBadge({ membership }: { membership: MembershipDTO }) {
  const state = membershipState(membership);
  return <span className={`badge ${state.tone} ${styles.membershipBadge}`}><Icon name="card" size={14} />{state.label}</span>;
}
function PaymentBadge({ status }: { status: PaymentDTO['status'] }) {
  return <span className={`badge ${status === 'paid' ? 'positive' : status === 'pending' ? 'warning' : 'negative'}`}>{paymentLabels[status]}</span>;
}

/* ---------- Aluno ---------- */

function PixCheckout({ payment, pix, onCancel, busy }: { payment: PaymentDTO; pix: PixDTO; onCancel: () => void; busy: boolean }) {
  const payload = pix.available ? pixPayload({ key: pix.key!, name: pix.name!, city: pix.city!, amountCents: payment.amountCents, txid: payment.reference }) : null;
  const [qr, setQr] = useState<string>(); const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!payload) return; let alive = true;
    // Loaded on demand: the QR encoder is only needed on this panel.
    import('qrcode').then(QR => QR.toDataURL(payload, { margin: 1, width: 280, errorCorrectionLevel: 'M', color: { dark: '#141715', light: '#ffffff' } })).then(url => { if (alive) setQr(url); }).catch(() => { if (alive) setQr(undefined); });
    return () => { alive = false; };
  }, [payload]);
  async function copy() {
    if (!payload) return;
    try { await navigator.clipboard.writeText(payload); setCopied(true); setTimeout(() => setCopied(false), 2500); } catch { setCopied(false); }
  }
  return <section className={styles.checkout} aria-labelledby="pix-title">
    <div className={styles.checkoutHead}><div><h2 id="pix-title">Pague com Pix</h2><p>{payment.planName} · {durationLabel(payment.durationDays)}</p></div><strong className={styles.amount}>{formatCents(payment.amountCents)}</strong></div>
    {!payload ? <Notice tone="warning">O Pix do Studio não está configurado no momento. Seu pedido continua registrado; tente novamente mais tarde.</Notice> : <div className={styles.checkoutBody}>
      <div className={styles.qr}>{qr ? (
        // A locally generated data: URL; next/image cannot optimize it.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={qr} alt={`QR Code Pix de ${formatCents(payment.amountCents)} para ${pix.name}`} width={240} height={240} />
      ) : <Loading label="Gerando QR Code…" />}</div>
      <div className={styles.checkoutSteps}>
        <ol><li>Abra o app do seu banco e escolha <strong>Pix → Ler QR Code</strong> ou <strong>Pix copia e cola</strong>.</li><li>Confira o recebedor: <strong>{pix.name}</strong>, e o valor de <strong>{formatCents(payment.amountCents)}</strong>.</li><li>Depois de pagar, o Studio confirma o recebimento e seu plano é ativado.</li></ol>
        <label className="label" htmlFor="pix-code">Pix copia e cola</label>
        <textarea id="pix-code" className={styles.pixCode} readOnly value={payload} rows={3} onFocus={event => event.currentTarget.select()} />
        <div className="actions"><Button actorExempt onClick={copy}><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Código copiado' : 'Copiar código Pix'}</Button><Button className="quiet" busy={busy} onClick={onCancel}>Cancelar pedido</Button></div>
        <p className="hint" role="status">{copied ? 'Cole o código no app do seu banco.' : `Identificador do pagamento: ${payment.reference}`}</p>
      </div>
    </div>}
  </section>;
}

export function StudentPlans() {
  const privateApi = usePrivateApi();
  const resource = useResource<StudentBillingDTO>('me/billing');
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<unknown>(); const [confirmPlan, setConfirmPlan] = useState<PlanDTO | null>(null);
  const data = resource.data;
  async function checkout(plan: PlanDTO) {
    setBusy(plan.id); setError(undefined);
    try { await privateApi.request<PaymentDTO>('me/billing/checkout', { method: 'POST', body: { planId: plan.id } }); setConfirmPlan(null); resource.reload(); }
    catch (error) { setError(error); resource.reload(); } finally { setBusy(null); }
  }
  async function cancel(payment: PaymentDTO) {
    setBusy(payment.id); setError(undefined);
    try { await privateApi.request(`me/billing/payments/${payment.id}/cancel`, { method: 'POST', body: {} }); resource.reload(); }
    catch (error) { setError(error); resource.reload(); } finally { setBusy(null); }
  }
  if (!data) return <><PageHeading title="Planos" description="Escolha seu plano e pague por Pix." />{resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading label="Carregando planos…" />}</>;
  const { membership, pix } = data; const pending = membership.pending;
  return <>
    <PageHeading title="Planos" description="Escolha seu plano e pague por Pix, direto para o Studio." />
    {resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}
    {error !== undefined && <ErrorState error={error} />}
    <section className={`${styles.current} ${membership.status === 'active' ? styles.currentActive : ''}`} aria-label="Seu plano atual">
      <span className={styles.currentLabel}>Seu plano</span>
      <h2>{membership.status === 'active' ? membership.planName : membership.status === 'expired' ? 'Plano vencido' : 'Nenhum plano ativo'}</h2>
      <p>{membership.status === 'active' ? `Válido até ${dateOnly(membership.validUntil!)}. Pagar antes do vencimento soma os dias ao final do plano atual.` : membership.status === 'expired' ? `Seu último plano venceu em ${dateOnly(membership.validUntil!)}.` : 'Escolha um dos planos abaixo para começar.'}</p>
      {data.requirePlan && membership.status !== 'active' && <Notice tone="warning">Para reservar aulas, você precisa de um plano ativo.</Notice>}
    </section>
    {pending && <PixCheckout payment={pending} pix={pix} busy={busy === pending.id} onCancel={() => cancel(pending)} />}
    <section style={{ marginTop: 36 }}>
      <div className={product.sectionHeading}><h2>{pending ? 'Trocar de plano' : 'Planos disponíveis'}</h2></div>
      {!pix.available && <Notice>Os pagamentos pelo site ainda não estão disponíveis. Fale com o Studio para contratar um plano.</Notice>}
      {data.plans.length === 0 ? <Empty title="Nenhum plano disponível no momento.">Os planos e valores estão sendo definidos pelo Studio.</Empty> :
        <div className={styles.planGrid}>{data.plans.map(plan => <article key={plan.id} className={`${styles.plan} ${pending?.planId === plan.id ? styles.planSelected : ''}`}>
          <h3>{plan.name}</h3><p className={styles.price}>{formatCents(plan.priceCents)}</p><p className={styles.duration}>{durationLabel(plan.durationDays)} de acesso</p>
          {plan.description && <p className={styles.description}>{plan.description}</p>}
          {pending?.planId === plan.id ? <span className="badge warning">Pedido em aberto</span> :
            <Button className={pending ? 'secondary' : ''} disabled={!pix.available || !!busy} busy={busy === plan.id} onClick={() => pending ? setConfirmPlan(plan) : checkout(plan)}>{pending ? 'Trocar para este' : 'Escolher plano'}</Button>}
        </article>)}</div>}
    </section>
    {data.payments.some(payment => payment.status !== 'pending') && <section style={{ marginTop: 40 }}>
      <div className={product.sectionHeading}><h2>Histórico de pagamentos</h2></div>
      <div className={product.catalogRows}>{data.payments.filter(payment => payment.status !== 'pending').map(payment => <article key={payment.id} className={product.catalogRow}><div><h2>{payment.planName}</h2><p>{formatCents(payment.amountCents)} · pedido em {dateOnly(payment.createdAt)}{payment.status === 'paid' && payment.expiresAt ? ` · válido de ${dateOnly(payment.startsAt!)} a ${dateOnly(payment.expiresAt)}` : ''}</p></div><div className="actions"><PaymentBadge status={payment.status} /></div></article>)}</div>
    </section>}
    {confirmPlan && pending && <Modal title={`Trocar para ${confirmPlan.name}?`} onClose={() => setConfirmPlan(null)} busy={!!busy}><p>O pedido em aberto de {pending.planName} ({formatCents(pending.amountCents)}) será cancelado e um novo código Pix de {formatCents(confirmPlan.priceCents)} será gerado. <strong>Se você já pagou o pedido anterior, não troque:</strong> aguarde a confirmação do Studio.</p><div className="actions"><Button busy={busy === confirmPlan.id} onClick={() => checkout(confirmPlan)}>Trocar de plano</Button><Button className="secondary" disabled={!!busy} onClick={() => setConfirmPlan(null)}>Manter pedido atual</Button></div></Modal>}
  </>;
}

/* ---------- Admin ---------- */

type Filter = 'all' | 'active' | 'pending' | 'expired' | 'none';
const filters: [Filter, string][] = [['all', 'Todos'], ['pending', 'Aguardando'], ['active', 'Em dia'], ['expired', 'Vencidos'], ['none', 'Sem plano']];
const matches = (row: StudentMembershipDTO, filter: Filter) => filter === 'all' || (filter === 'pending' ? !!row.membership.pending : row.membership.status === filter);

function DecisionDialog({ payment, studentName, onClose, onDone }: { payment: PaymentDTO; studentName: string; onClose: () => void; onDone: (message: string) => void }) {
  const privateApi = usePrivateApi(); const [busy, setBusy] = useState<'confirm' | 'reject' | null>(null); const [error, setError] = useState<unknown>();
  async function decide(kind: 'confirm' | 'reject') {
    setBusy(kind); setError(undefined);
    try { await privateApi.request(`admin/payments/${payment.id}/${kind}`, { method: 'POST', body: {}, version: payment.version }); onDone(kind === 'confirm' ? `Pagamento de ${studentName} confirmado. O plano já está ativo.` : `Pagamento de ${studentName} recusado.`); }
    catch (error) { setError(error); revalidateStudio(); } finally { setBusy(null); }
  }
  return <Modal title={`Pagamento de ${studentName}`} onClose={onClose} busy={!!busy}>
    <dl className={product.details}><div><dt>Plano</dt><dd>{payment.planName} · {durationLabel(payment.durationDays)}</dd></div><div><dt>Valor</dt><dd>{formatCents(payment.amountCents)}</dd></div><div><dt>Identificador</dt><dd className="number">{payment.reference}</dd></div><div><dt>Pedido em</dt><dd>{dateOnly(payment.createdAt)}</dd></div></dl>
    <Notice tone="warning">Só confirme depois de conferir no extrato que o Pix de <strong>{formatCents(payment.amountCents)}</strong> caiu na conta. O identificador acima costuma aparecer nos detalhes do Pix recebido.</Notice>
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button busy={busy === 'confirm'} disabled={!!busy || (error instanceof RequestError && error.code === 'PAYMENT_NOT_PENDING')} onClick={() => decide('confirm')}><Icon name="check" />Confirmar pagamento</Button><Button className="danger" busy={busy === 'reject'} disabled={!!busy} onClick={() => decide('reject')}>Recusar</Button><Button className="secondary" disabled={!!busy} onClick={onClose}>Voltar</Button></div>
  </Modal>;
}

function MembershipsPanel({ onDecide }: { onDecide: (payment: PaymentDTO, name: string) => void }) {
  const rows = useResource<StudentMembershipDTO[]>('admin/memberships');
  const [filter, setFilter] = useState<Filter>('pending'); const [search, setSearch] = useState('');
  const list = (rows.data ?? []).filter(row => !row.archivedAt);
  const counts = Object.fromEntries(filters.map(([key]) => [key, list.filter(row => matches(row, key)).length])) as Record<Filter, number>;
  const term = search.trim().toLowerCase();
  const visible = list.filter(row => matches(row, filter) && (!term || row.fullName.toLowerCase().includes(term)));
  if (!rows.data) return rows.error !== undefined ? <ErrorState error={rows.error} retry={rows.reload} /> : <Loading label="Carregando alunos…" />;
  return <>
    <div className={product.summaryStrip}><div><strong>{counts.active}</strong><span>Alunos em dia</span></div><div><strong>{counts.pending}</strong><span>Aguardando confirmação</span></div><div><strong>{counts.expired + counts.none}</strong><span>Vencidos ou sem plano</span></div></div>
    <div className={styles.filterBar} role="group" aria-label="Filtrar alunos por situação">{filters.map(([key, label]) => <button key={key} type="button" className={styles.chip} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}<span>{counts[key]}</span></button>)}</div>
    <div className={product.catalogToolbar}><Field label="Buscar aluno" type="search" maxLength={120} value={search} onChange={event => setSearch(event.target.value)} /><Button className="secondary" onClick={rows.reload}><Icon name="refresh" />Atualizar</Button></div>
    {visible.length === 0 ? <Empty title={filter === 'pending' ? 'Nenhum pagamento aguardando confirmação.' : 'Nenhum aluno neste filtro.'}>{term ? 'Experimente outro nome.' : 'Escolha outro filtro para ver mais alunos.'}</Empty> :
      <div className={product.catalogRows}>{visible.map(row => <article key={row.studentId} className={product.catalogRow}><div><h2>{row.fullName}</h2><p><MembershipBadge membership={row.membership} /></p>{row.membership.pending && <p>Pedido: {row.membership.pending.planName} · {formatCents(row.membership.pending.amountCents)} · <span className="number">{row.membership.pending.reference}</span></p>}</div>{row.membership.pending && <div className="actions"><Button onClick={() => onDecide(row.membership.pending!, row.fullName)}>Conferir pagamento</Button></div>}</article>)}</div>}
  </>;
}

function PaymentsPanel({ onDecide }: { onDecide: (payment: PaymentDTO, name: string) => void }) {
  const [status, setStatus] = useState<'' | PaymentDTO['status']>(''); const [offset, setOffset] = useState(0);
  const list = useResource<PageResult<AdminPaymentDTO>>(`admin/payments?limit=20&offset=${offset}${status ? `&status=${status}` : ''}`);
  return <>
    <div className={product.catalogToolbar}><div className="field"><label htmlFor="payment-status">Situação</label><select id="payment-status" value={status} onChange={event => { setStatus(event.target.value as typeof status); setOffset(0); }}><option value="">Todas</option>{Object.entries(paymentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div><Button className="secondary" onClick={list.reload}><Icon name="refresh" />Atualizar</Button></div>
    {list.loading && !list.data && <Loading label="Carregando pagamentos…" />}
    {list.error !== undefined ? <ErrorState error={list.error} retry={list.reload} /> : list.data && !list.data.items.length ? <Empty title="Nenhum pagamento neste filtro." /> :
      <div className={product.catalogRows}>{list.data?.items.map(item => <article key={item.id} className={product.catalogRow}><div><PaymentBadge status={item.status} /><h2 style={{ marginTop: 8 }}>{item.studentName}</h2><p>{item.planName} · {formatCents(item.amountCents)} · pedido em {dateOnly(item.createdAt)}</p><p><span className="number">{item.reference}</span>{item.status === 'paid' && item.expiresAt ? ` · válido até ${dateOnly(item.expiresAt)}` : ''}</p></div>{item.status === 'pending' && <div className="actions"><Button onClick={() => onDecide(item, item.studentName)}>Conferir pagamento</Button></div>}</article>)}</div>}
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

function PlanEditor({ plan, onClose, onSaved }: { plan: PlanDTO | 'new'; onClose: () => void; onSaved: () => void }) {
  const privateApi = usePrivateApi(); const current = plan === 'new' ? null : plan;
  const [values, setValues] = useState({ name: current?.name ?? '', description: current?.description ?? '', price: toReais(current?.priceCents ?? null), durationDays: String(current?.durationDays ?? 30), active: current?.active ?? false });
  const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  useUnsavedChanges(true);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const priceCents = parseReais(values.price);
    const input = { name: values.name, description: values.description.trim() || null, priceCents: priceCents ?? null, durationDays: Number(values.durationDays), active: values.active };
    const parsed = (current ? planUpdate : planCreate).safeParse(input);
    const failures: Record<string, string> = {};
    if (priceCents === undefined) failures.priceCents = 'Use o formato 150,00.';
    if (!parsed.success) for (const issue of parsed.error.issues) failures[String(issue.path[0] ?? 'name')] ??= issue.message.startsWith('Defina') ? issue.message : 'Confira este campo.';
    setErrors(failures); if (Object.keys(failures).length || !parsed.success) { focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try { await privateApi.request(current ? `admin/plans/${current.id}` : 'admin/plans', { method: current ? 'PATCH' : 'POST', body: parsed.data, version: current?.version }); onSaved(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  return <Modal title={current ? `Editar ${current.name}` : 'Novo plano'} onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit} noValidate>
    <Field label="Nome do plano" required maxLength={60} value={values.name} onChange={event => setValues({ ...values, name: event.target.value })} error={errors.name} />
    <div className="form-grid"><Field label="Preço (R$)" inputMode="decimal" placeholder="Ex.: 150,00" value={values.price} onChange={event => setValues({ ...values, price: event.target.value })} error={errors.priceCents} hint="Deixe vazio enquanto o valor não estiver definido." /><Field label="Duração (dias)" type="number" min={1} max={730} required value={values.durationDays} onChange={event => setValues({ ...values, durationDays: event.target.value })} error={errors.durationDays} hint="30 = mensal, 90 = trimestral." /></div>
    <div className="field"><label htmlFor="plan-description">Descrição (opcional)</label><textarea id="plan-description" maxLength={280} rows={3} value={values.description} onChange={event => setValues({ ...values, description: event.target.value })} /></div>
    <label className="check-label"><input type="checkbox" checked={values.active} onChange={event => setValues({ ...values, active: event.target.checked })} />Disponível para os alunos contratarem</label>
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button type="submit" busy={busy}>Salvar plano</Button><Button className="secondary" disabled={busy} onClick={onClose}>Cancelar</Button></div>
    {current && <p className="hint">Alterar o preço não muda pedidos já gerados.</p>}
  </form></Modal>;
}

function SettingsPanel() {
  const privateApi = usePrivateApi(); const resource = useResource<AdminBillingDTO>('admin/billing');
  const [values, setValues] = useState<{ pixKey: string; pixName: string; pixCity: string; requirePlan: boolean } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [saved, setSaved] = useState(''); const [editor, setEditor] = useState<PlanDTO | 'new' | null>(null);
  const data = resource.data; const dirty = !!values && !!data && (values.pixKey !== (data.billing.pixKey ?? '') || values.pixName !== (data.billing.pixName ?? '') || values.pixCity !== (data.billing.pixCity ?? '') || values.requirePlan !== data.billing.requirePlan);
  useUnsavedChanges(dirty);
  useEffect(() => { if (data && !values) setValues({ pixKey: data.billing.pixKey ?? '', pixName: data.billing.pixName ?? '', pixCity: data.billing.pixCity ?? '', requirePlan: data.billing.requirePlan }); }, [data, values]);
  if (!data || !values) return resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading />;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || !values || !data) return;
    const parsed = billingUpdate.safeParse({ pixKey: values.pixKey.trim() || null, pixName: values.pixName.trim() || null, pixCity: values.pixCity.trim() || null, requirePlan: values.requirePlan });
    if (!parsed.success) { setErrors(Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), issue.message.length > 20 ? issue.message : 'Confira este campo.']))); focusInvalid(event.currentTarget); return; }
    setErrors({}); setBusy(true); setError(undefined); setSaved('');
    try { await privateApi.request('admin/billing', { method: 'PATCH', body: parsed.data, version: data.billing.version }); setValues(null); setSaved('Configurações de pagamento salvas.'); resource.reload(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  const turningOn = values.requirePlan && !data.billing.requirePlan;
  return <>
    {saved && <Notice tone="success">{saved}</Notice>}
    <form className={`form-stack ${styles.settingsForm}`} onSubmit={save} noValidate>
      <h2>Recebedor do Pix</h2>
      <p className="muted">Os alunos pagam direto para esta chave. O nome e a cidade aparecem no app do banco de quem paga.</p>
      <Field label="Chave Pix" maxLength={77} value={values.pixKey} onChange={event => setValues({ ...values, pixKey: event.target.value })} error={errors.pixKey} hint="E-mail, CPF/CNPJ só com números, telefone +55DDDNÚMERO ou chave aleatória." />
      <div className="form-grid"><Field label="Nome do recebedor" maxLength={25} value={values.pixName} onChange={event => setValues({ ...values, pixName: event.target.value })} error={errors.pixName} hint="Até 25 caracteres." /><Field label="Cidade" maxLength={15} value={values.pixCity} onChange={event => setValues({ ...values, pixCity: event.target.value })} error={errors.pixCity} hint="Até 15 caracteres." /></div>
      <h2 style={{ marginTop: 16 }}>Bloqueio de reservas</h2>
      <label className="check-label"><input type="checkbox" checked={values.requirePlan} onChange={event => setValues({ ...values, requirePlan: event.target.checked })} />Exigir plano ativo para o aluno reservar aulas</label>
      <p className="hint">Reservas feitas pelo admin em nome do aluno sempre passam. Reservas já feitas não são canceladas.</p>
      {turningOn && <Notice tone="warning">Ao salvar, alunos sem plano pago deixam de conseguir reservar. Confirme antes os pagamentos dos alunos atuais.</Notice>}
      {error !== undefined && <ErrorState error={error} />}
      {error instanceof RequestError && error.code === 'VERSION_CONFLICT' && <Button className="secondary" onClick={() => { setValues(null); setError(undefined); resource.reload(); }}>Recarregar configurações</Button>}
      <div className="actions"><Button type="submit" busy={busy} disabled={!dirty}>Salvar configurações</Button></div>
    </form>
    <section style={{ marginTop: 40 }}>
      <div className={product.sectionHeading}><h2>Planos</h2><Button onClick={() => setEditor('new')}>Adicionar plano</Button></div>
      <div className={product.catalogRows}>{data.plans.map(plan => <article key={plan.id} className={product.catalogRow}><div><h2>{plan.name}</h2><p>{formatCents(plan.priceCents)} · {durationLabel(plan.durationDays)}</p><p><span className={`badge ${plan.active ? 'positive' : ''}`}>{plan.active ? 'Disponível para alunos' : plan.priceCents == null ? 'Rascunho · preço a definir' : 'Oculto'}</span></p>{plan.description && <p>{plan.description}</p>}</div><div className="actions"><Button className="secondary" onClick={() => setEditor(plan)}>Editar</Button></div></article>)}</div>
    </section>
    {editor && <PlanEditor plan={editor} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); setSaved('Plano salvo.'); resource.reload(); }} />}
  </>;
}

export function AdminPayments() {
  const [tab, setTab] = useState<'students' | 'payments' | 'settings'>('students');
  const [decision, setDecision] = useState<{ payment: PaymentDTO; name: string } | null>(null); const [success, setSuccess] = useState('');
  const decide = (payment: PaymentDTO, name: string) => { setSuccess(''); setDecision({ payment, name }); };
  return <>
    <PageHeading title="Pagamentos" description="Planos dos alunos, pedidos de Pix e configurações de recebimento." />
    {success && <Notice tone="success">{success}</Notice>}
    <div className="tabs" role="tablist" aria-label="Seções de pagamentos">{([['students', 'Alunos'], ['payments', 'Pedidos'], ['settings', 'Planos e Pix']] as const).map(([key, label]) => <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{label}</button>)}</div>
    <div role="tabpanel">{tab === 'students' ? <MembershipsPanel onDecide={decide} /> : tab === 'payments' ? <PaymentsPanel onDecide={decide} /> : <SettingsPanel />}</div>
    {decision && <DecisionDialog payment={decision.payment} studentName={decision.name} onClose={() => setDecision(null)} onDone={message => { setDecision(null); setSuccess(message); revalidateStudio(); }} />}
  </>;
}
