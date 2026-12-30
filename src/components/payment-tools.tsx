'use client';
// Admin: register a payment made outside the app (cash, card, Pix, courtesy)
// and undo a paid one. Contracts: POST admin/payments, POST admin/payments/:id/void.
import { useMemo, useState, type FormEvent } from 'react';
import type { AdminBillingDTO, StudentMembershipDTO } from '@/contracts';
import { formatCents } from '@/lib/pix';
import { RequestError } from '@/lib/ui/api';
import { allPages, useResource } from '@/lib/ui/hooks';
import { methodLabel, methodLabels, parseReais, plainText, toReais } from '@/lib/ui/extras';
import type { Student } from '@/lib/ui/types';
import { manualPaymentMethods, type AdminPaymentV2, type PaymentMethod, type PaymentStatusV2 } from '@/lib/ui/types-v2';
import { Button, ErrorState, Field, focusInvalid, Icon, Loading, Modal, Notice } from './ui';
import { usePrivateApi } from './private-actor';
import styles from './v2.module.css';

export const paymentStatusLabels: Record<PaymentStatusV2, string> = { pending: 'Aguardando confirmação', paid: 'Pago', rejected: 'Recusado', cancelled: 'Cancelado', voided: 'Desfeito' };
export function PaymentStatusBadge({ status }: { status: PaymentStatusV2 }) {
  return <span className={`badge ${status === 'paid' ? 'positive' : status === 'pending' ? 'warning' : 'negative'}`}>{paymentStatusLabels[status] ?? status}</span>;
}
const dateOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });

// "Dinheiro · Obs.: pagou na recepção" / "Desfeito em 10/12: lançado errado".
export function PaymentExtraLine({ payment }: { payment: Pick<AdminPaymentV2, 'method' | 'note' | 'status' | 'voidedAt' | 'voidReason'> }) {
  const method = methodLabel(payment.method);
  if (!method && !payment.note && payment.status !== 'voided') return null;
  return <div className={styles.paymentMeta}>
    {method && <span className="badge">{method}</span>}
    {payment.note && <span className="muted">Obs.: {payment.note}</span>}
    {payment.status === 'voided' && <span className="muted">Desfeito{payment.voidedAt ? ` em ${dateOnly(payment.voidedAt)}` : ''}{payment.voidReason ? `: ${payment.voidReason}` : ''}</span>}
  </div>;
}

export function newKey() { return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k${Date.now()}${Math.random().toString(36).slice(2)}`; }

export function ManualPaymentDialog({ initialStudent, onClose, onDone }: { initialStudent?: { id: string; fullName: string }; onClose: () => void; onDone: (message: string) => void }) {
  const privateApi = usePrivateApi();
  const students = useResource<Student[]>(initialStudent ? null : 'admin/students', allPages);
  const billing = useResource<AdminBillingDTO>('admin/billing');
  const plans = useMemo(() => (billing.data?.plans ?? []).filter(plan => plan.priceCents != null).sort((a, b) => Number(b.active) - Number(a.active) || a.sortOrder - b.sortOrder), [billing.data]);
  const [student, setStudent] = useState<{ id: string; fullName: string } | null>(initialStudent ?? null);
  const [search, setSearch] = useState(''); const [planId, setPlanId] = useState(''); const [method, setMethod] = useState<PaymentMethod>('pix');
  const [typed, setTyped] = useState<string | null>(null); const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  // One key per dialog: retrying after an uncertain answer cannot create a second payment.
  const [key] = useState(newKey);
  const plan = plans.find(item => item.id === planId);
  const courtesy = method === 'courtesy';
  // A student who never paid has the first-purchase price: the amount follows the plan and the student until someone types another one.
  const hasFirst = plan?.firstPurchasePriceCents != null;
  const memberships = useResource<StudentMembershipDTO[]>(hasFirst ? 'admin/memberships' : null);
  const checking = hasFirst && !!student && !memberships.data && memberships.error === undefined;
  const first = hasFirst && !!student && !!memberships.data?.find(row => row.studentId === student.id)?.firstPurchase;
  const amount = courtesy ? '0,00' : typed ?? (plan ? toReais(first ? plan.firstPurchasePriceCents! : plan.effectivePriceCents ?? plan.priceCents) : '');
  const term = plainText(search);
  const options = (students.data ?? []).filter(item => !item.archivedAt && plainText(item.fullName).includes(term)).slice(0, 30);
  function choosePlan(id: string) { setPlanId(id); setTyped(null); setErrors({ ...errors, planId: '' }); }
  function chooseMethod(value: PaymentMethod) { setMethod(value); if (value === 'courtesy' || courtesy) setTyped(null); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy || checking) return;
    const cents = courtesy ? 0 : parseReais(amount); const failures: Record<string, string> = {};
    if (!student) failures.student = 'Escolha o aluno.';
    if (!plan) failures.planId = 'Escolha o plano.';
    if (!courtesy && (cents == null || cents === undefined || cents > 10_000_000)) failures.amount = 'Informe o valor, por exemplo 150,00.';
    if (note.trim().length > 200) failures.note = 'Use até 200 caracteres.';
    setErrors(failures); if (Object.keys(failures).length) { focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try {
      await privateApi.request<AdminPaymentV2>('admin/payments', { method: 'POST', key, body: { studentId: student!.id, planId: plan!.id, method, ...(courtesy ? {} : { amountCents: cents! }), ...(note.trim() ? { note: note.trim() } : {}) } });
      onDone(`Pagamento de ${student!.fullName} lançado (${methodLabels[method]}${courtesy ? '' : `, ${formatCents(cents!)}`}). O plano ${plan!.name} já está ativo.`);
    } catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  const uncertain = error instanceof RequestError && error.ambiguous;
  return <Modal title="Registrar pagamento" onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit} noValidate>
    <p className="muted">Para Pix recebido fora do app (por exemplo, direto na sua conta) ou cortesia. O Studio aceita somente Pix. O plano fica ativo na hora, mesmo para aluno que ainda não usa o app.</p>
    {student ? <div className="field"><span className="label">Aluno</span><div className={styles.chosen}><strong>{student.fullName}</strong>{!initialStudent && <button type="button" className="text-button" onClick={() => setStudent(null)}>Trocar</button>}</div></div> : <div className={styles.studentPicker}>
      <Field label="Aluno" type="search" placeholder="Digite o nome" maxLength={120} value={search} onChange={event => setSearch(event.target.value)} error={errors.student} autoComplete="off" />
      {students.loading && !students.data ? <Loading label="Carregando alunos…" /> : students.error !== undefined ? <ErrorState error={students.error} retry={students.reload} /> :
        options.length ? <ul className={styles.studentOptions} aria-label="Alunos encontrados">{options.map(item => <li key={item.id}><button type="button" onClick={() => { setStudent({ id: item.id, fullName: item.fullName }); setErrors({ ...errors, student: '' }); }}>{item.fullName}{!item.userId ? <span className="muted"> · não usa o app</span> : null}</button></li>)}</ul> : <p className="hint">Nenhum aluno com este nome.</p>}
    </div>}
    <div className="field"><label htmlFor="manual-plan">Plano</label>{billing.loading && !billing.data ? <Loading /> : billing.error !== undefined ? <ErrorState error={billing.error} retry={billing.reload} /> :
      <select id="manual-plan" value={planId} onChange={event => choosePlan(event.target.value)} aria-invalid={!!errors.planId || undefined} aria-describedby={errors.planId ? 'manual-plan-error' : undefined}><option value="">Selecione</option>{plans.map(item => <option key={item.id} value={item.id}>{item.name} · {formatCents(item.effectivePriceCents ?? item.priceCents)}{item.active ? '' : ' (oculto)'}</option>)}</select>}
      {errors.planId && <p id="manual-plan-error" className="field-error">{errors.planId}</p>}</div>
    <fieldset><legend>Forma de pagamento</legend><div className="actions" style={{ marginTop: 8 }}>{manualPaymentMethods.map(value => <label key={value} className="check-label"><input type="radio" name="manual-method" value={value} checked={method === value} onChange={() => chooseMethod(value)} />{methodLabels[value]}</label>)}</div></fieldset>
    <Field label="Valor (R$)" inputMode="decimal" value={amount} readOnly={courtesy} aria-readonly={courtesy || undefined} onChange={event => { setTyped(event.target.value); setErrors({ ...errors, amount: '' }); }} error={errors.amount} hint={courtesy ? 'Cortesia é sempre R$ 0,00.' : checking ? 'Conferindo se é a primeira compra do aluno…' : first ? `Primeira compra deste aluno: ${plan!.firstPurchasePercent}% de desconto (preço normal ${formatCents(plan!.priceCents)}). Ajuste se cobrou outro valor.` : 'Preenchido com o preço do plano. Ajuste se cobrou outro valor.'} />
    <div className="field"><label htmlFor="manual-note">Observação (opcional)</label><textarea id="manual-note" rows={2} maxLength={200} value={note} onChange={event => setNote(event.target.value)} aria-invalid={!!errors.note || undefined} /><p className="hint">{note.length}/200</p></div>
    {error !== undefined && <ErrorState error={error} />}
    {uncertain && <Notice tone="warning">Não sabemos se o pagamento foi registrado. Tocar em “Registrar pagamento” de novo é seguro: não duplica.</Notice>}
    <div className="actions"><Button type="submit" busy={busy || checking}><Icon name="check" />Registrar pagamento</Button><Button className="secondary" disabled={busy} onClick={onClose}>Cancelar</Button></div>
  </form></Modal>;
}

export function VoidPaymentDialog({ payment, onClose, onDone }: { payment: AdminPaymentV2; onClose: () => void; onDone: (message: string) => void }) {
  const privateApi = usePrivateApi();
  const [reason, setReason] = useState(''); const [invalid, setInvalid] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const text = reason.trim();
    if (text.length < 3 || text.length > 200) { setInvalid(true); focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try { await privateApi.request<AdminPaymentV2>(`admin/payments/${payment.id}/void`, { method: 'POST', body: { reason: text }, version: payment.version }); onDone(`Pagamento de ${payment.studentName} desfeito. ${payment.kind === 'credits' ? 'As aulas do pacote' : 'O plano'} deixaram de contar.`); }
    catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  const blocked = error instanceof RequestError && ['PAYMENT_IN_USE', 'VERSION_CONFLICT', 'PAYMENT_NOT_PAID'].includes(error.code);
  return <Modal title={`Desfazer pagamento de ${payment.studentName}?`} onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit} noValidate>
    <p><strong>{payment.planName}</strong> · {formatCents(payment.amountCents)}{methodLabel(payment.method) ? ` · ${methodLabel(payment.method)}` : ''}<br /><span className="number">{payment.reference}</span></p>
    <Notice tone="warning">{payment.kind === 'credits' ? `As aulas deste pacote deixam de contar para o aluno${payment.creditsShared ? ' e para quem recebeu aulas dele' : ''}.` : 'O plano deixa de contar. Reservas já feitas continuam valendo.'} Use para corrigir um lançamento errado ou um pagamento devolvido.</Notice>
    <div className="field"><label htmlFor="void-reason">Motivo (obrigatório)</label><textarea id="void-reason" rows={2} maxLength={200} value={reason} onChange={event => { setReason(event.target.value); setInvalid(false); }} aria-invalid={invalid || undefined} aria-describedby="void-reason-help" placeholder="Ex.: lançado no aluno errado" /><p id="void-reason-help" className={invalid ? 'field-error' : 'hint'}>{invalid ? 'Escreva o motivo (de 3 a 200 caracteres).' : 'Fica registrado no histórico do pagamento.'}</p></div>
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button type="submit" className="danger" busy={busy} disabled={blocked}>Sim, desfazer pagamento</Button><Button className="secondary" disabled={busy} onClick={onClose}>Não desfazer</Button></div>
  </form></Modal>;
}
