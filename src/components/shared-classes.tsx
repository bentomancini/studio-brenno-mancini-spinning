'use client';
// Classes of the 20-class pack sent to another account (e.g. a relative) and taken back.
// Contracts: POST me/credits/share, POST me/credits/:giftId/take-back.
import { useState, type FormEvent } from 'react';
import { creditsShare, type ClassesMovedDTO, type MembershipDTO, type PaymentDTO, type SharedClassesDTO, type StudentBillingDTO } from '@/contracts';
import { RequestError } from '@/lib/ui/api';
import { revalidateStudio } from '@/lib/ui/hooks';
import { STUDIO_TIMEZONE } from '@/lib/ui/format';
import { Button, ErrorState, Field, focusInvalid, Icon, Modal, Notice } from './ui';
import { usePrivateApi } from './private-actor';
import { newKey } from './payment-tools';
import product from './product.module.css';

const classes = (n: number) => `${n} ${n === 1 ? 'aula' : 'aulas'}`;
const dateOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { timeZone: STUDIO_TIMEZONE, day: '2-digit', month: '2-digit', year: 'numeric' });
const people = (items: SharedClassesDTO[]) => items.map(item => `${item.studentName} (${classes(item.credits)}, ${item.left === 0 ? 'todas usadas' : `${item.left} para usar`})`).join(', ');

/** Admin: who the student shares classes with. */
export function SharedSummary({ shared }: { shared: MembershipDTO['shared'] }) {
  return <>
    {!!shared?.given.length && <p className="muted">Enviou aulas para {people(shared.given)}.</p>}
    {!!shared?.received.length && <p className="muted">Recebeu aulas de {people(shared.received)}.</p>}
  </>;
}

/** Student, inside "Seu plano": where the received classes came from. */
export function ReceivedClasses({ shared }: { shared: MembershipDTO['shared'] }) {
  return <>{shared?.received.filter(item => item.left > 0).map(item => <p key={item.id}><strong>{item.studentName}</strong> enviou {classes(item.credits)} para você{item.left < item.credits ? ` (${item.left} para usar)` : ''}, com validade até {dateOnly(item.expiresAt)}.</p>)}</>;
}

/** Student who bought a pack that can be shared: send classes and take them back. */
export function ShareClasses({ billing, reload }: { billing: StudentBillingDTO; reload: () => void }) {
  const [sharing, setSharing] = useState(false); const [taking, setTaking] = useState<SharedClassesDTO | null>(null); const [success, setSuccess] = useState('');
  const packs = billing.payments.filter(item => item.shareable && item.status === 'paid' && Date.parse(item.expiresAt!) > Date.now()).sort((a, b) => a.expiresAt!.localeCompare(b.expiresAt!));
  const given = billing.membership.shared?.given ?? [];
  if (!packs.length) return null;
  const some = packs.some(item => (item.creditsLeft ?? 0) > 0);
  const done = (message: string) => { setSharing(false); setTaking(null); setSuccess(message); reload(); revalidateStudio(); };
  return <section style={{ marginTop: 36 }} aria-labelledby="share-title">
    <div className={product.sectionHeading}><h2 id="share-title">Dividir com a família</h2></div>
    <p className="muted">Envie aulas do seu {packs[0].planName} para outra pessoa. Ela precisa ter a própria conta aqui no site e reserva sozinha.</p>
    {success && <Notice tone="success">{success}</Notice>}
    {given.length > 0 && <div className={product.catalogRows} style={{ marginTop: 16 }}>{given.map(item => <article key={item.id} className={product.catalogRow}>
      <div><h3>{item.studentName}</h3><p>{classes(item.credits)} · {item.left === 0 ? 'todas usadas ou reservadas' : item.left === item.credits ? 'nenhuma usada ainda' : `${item.left} para usar`} · até {dateOnly(item.expiresAt)}</p></div>
      {item.left > 0 && <div className="actions"><Button className="quiet" aria-label={`Pegar de volta as aulas de ${item.studentName}`} onClick={() => { setSuccess(''); setTaking(item); }}>Pegar de volta</Button></div>}
    </article>)}</div>}
    <div className="actions" style={{ marginTop: 16 }}><Button className="secondary" disabled={!some} onClick={() => { setSuccess(''); setSharing(true); }}><Icon name="user" />Enviar aulas</Button></div>
    {!some && <p className="hint">Você não tem mais aulas para enviar.</p>}
    {sharing && <ShareDialog packs={packs} onClose={() => setSharing(false)} onDone={done} />}
    {taking && <TakeBackDialog item={given.find(item => item.id === taking.id) ?? taking} onClose={() => setTaking(null)} onDone={done} />}
  </section>;
}

function ShareDialog({ packs, onClose, onDone }: { packs: PaymentDTO[]; onClose: () => void; onDone: (message: string) => void }) {
  // The pack that ends first is offered first, as in the bookings. Its balance is always the latest one: it may change with this window open.
  const privateApi = usePrivateApi(); const [chosen, setChosen] = useState(() => (packs.find(item => (item.creditsLeft ?? 0) > 0) ?? packs[0]).id);
  const options = packs.filter(item => (item.creditsLeft ?? 0) > 0 || item.id === chosen); const several = options.length > 1; const pack = options.find(item => item.id === chosen) ?? packs[0]; const left = pack.creditsLeft ?? 0;
  const [email, setEmail] = useState(''); const [amount, setAmount] = useState('1'); const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  // Sending the same thing again after an uncertain answer does not send the classes twice.
  const [key, setKey] = useState(newKey);
  const change = (field: string, apply: () => void) => { apply(); setKey(newKey()); setError(undefined); setErrors({ ...errors, [field]: '' }); };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const parsed = creditsShare.safeParse({ paymentId: pack.id, email: email.trim(), credits: Number(amount) }); const failures: Record<string, string> = {};
    if (!parsed.success) for (const issue of parsed.error.issues) failures[String(issue.path[0])] = issue.path[0] === 'email' ? 'Digite o e-mail da pessoa, por exemplo maria@gmail.com.' : 'Escreva quantas aulas quer enviar.';
    if (!failures.credits && Number(amount) > left) failures.credits = `${several ? 'Este pacote' : 'Você'} tem ${classes(left)} para enviar.`;
    setErrors(failures); if (!parsed.success || failures.credits) { focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try {
      const moved = await privateApi.request<ClassesMovedDTO>('me/credits/share', { method: 'POST', key, body: parsed.data });
      onDone(`Pronto! ${moved.studentName} recebeu ${classes(moved.credits)}. ${moved.notified ? 'Vamos avisar a pessoa por e-mail.' : 'Avise a pessoa: é só entrar e reservar.'}`);
    } catch (caught) { setError(caught); setBusy(false); if (!(caught instanceof RequestError && caught.ambiguous)) revalidateStudio(); }
  }
  const noAccount = error instanceof RequestError && error.code === 'RECIPIENT_NOT_FOUND';
  const invitation = `https://wa.me/?text=${encodeURIComponent(`Oi! Quero enviar aulas de spinning do Sprint Club Holambra para você. Crie sua conta neste link e me avise: ${typeof window === 'undefined' ? '' : window.location.origin}/cadastro`)}`;
  return <Modal title="Enviar aulas" onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit} noValidate>
    {several ? <div className="field"><label htmlFor="share-pack">De qual pacote</label><select id="share-pack" value={pack.id} onChange={event => change('credits', () => setChosen(event.target.value))}>{options.map(item => <option key={item.id} value={item.id}>{classes(item.creditsLeft ?? 0)}, até {dateOnly(item.expiresAt!)}</option>)}</select></div>
      : <p>Você tem <strong>{classes(left)}</strong> para enviar, para usar até {dateOnly(pack.expiresAt!)}.</p>}
    <Field label="E-mail da pessoa" type="email" inputMode="email" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={254} value={email} onChange={event => change('email', () => setEmail(event.target.value))} error={errors.email} hint="O mesmo e-mail que ela usa para entrar neste site." />
    <Field label="Quantas aulas" type="number" inputMode="numeric" min={1} max={left} step={1} value={amount} onChange={event => change('credits', () => setAmount(event.target.value))} error={errors.credits} hint="O que ela não usar, você pode pegar de volta." />
    {error !== undefined && <ErrorState error={error} />}
    {noAccount && <a className="button secondary" href={invitation} target="_blank" rel="noopener noreferrer"><Icon name="message" />Convidar pelo WhatsApp</a>}
    <div className="actions"><Button type="submit" busy={busy}><Icon name="check" />Enviar aulas</Button><Button className="secondary" disabled={busy} onClick={onClose}>Cancelar</Button></div>
  </form></Modal>;
}

function TakeBackDialog({ item, onClose, onDone }: { item: SharedClassesDTO; onClose: () => void; onDone: (message: string) => void }) {
  const privateApi = usePrivateApi(); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  async function takeBack() {
    if (busy) return; setBusy(true); setError(undefined);
    try {
      const moved = await privateApi.request<ClassesMovedDTO>(`me/credits/${item.id}/take-back`, { method: 'POST', body: {} });
      onDone(moved.credits ? `${moved.credits === 1 ? '1 aula voltou' : `${moved.credits} aulas voltaram`} para você.` : `${moved.studentName} já usou ou reservou todas as aulas. Nada voltou.`);
    } catch (caught) { setError(caught); setBusy(false); }
  }
  return <Modal title={`Pegar de volta as aulas de ${item.studentName}?`} onClose={onClose} busy={busy}>
    <p>{item.left === 1 ? 'A aula que ainda não foi usada volta' : `As ${item.left} aulas que ainda não foram usadas voltam`} para você. As aulas que {item.studentName} já reservou continuam valendo.</p>
    {error !== undefined && <ErrorState error={error} />}
    <div className="actions"><Button className="danger" busy={busy} onClick={takeBack}>Pegar de volta</Button><Button className="secondary" disabled={busy} onClick={onClose}>Deixar como está</Button></div>
  </Modal>;
}
