'use client';
// Admin, class page: "Enviar recado aos alunos" and the class waitlist (SPEC A2).
// The waitlist card hides itself when the backend does not offer it (404/503).
import { useState, type FormEvent } from 'react';
import type { SessionDTO } from '@/contracts';
import { RequestError } from '@/lib/ui/api';
import { useResource } from '@/lib/ui/hooks';
import { shortDateTime } from '@/lib/ui/format';
import type { PageResult, Reservation } from '@/lib/ui/types';
import { CLASS_MESSAGE_MAX, CLASS_MESSAGE_MIN, type AdminWaitlistDTO, type ClassMessageResult, type SessionV2 } from '@/lib/ui/types-v2';
import { Button, ErrorState, Icon, Loading, Modal, Notice } from './ui';
import { usePrivateApi } from './private-actor';
import styles from './v2.module.css';

const unavailable = (error: unknown) => error instanceof RequestError && (error.status === 404 || error.status === 501 || error.status === 503);
function newKey() { return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k${Date.now()}${Math.random().toString(36).slice(2)}`; }

export function ClassTools({ session }: { session: SessionDTO }) {
  const reservations = useResource<PageResult<Reservation>>(`admin/reservations?sessionId=${session.id}&limit=100`);
  const confirmed = reservations.data?.items.filter(item => item.status === 'confirmed').length ?? null;
  const open = session.sessionStatus === 'published' && Date.parse(session.endsAt) > Date.now();
  if (!open) return null;
  return <div className={styles.classTools}><ClassMessage session={session} confirmed={confirmed} /><ClassWaitlist session={session} /></div>;
}

function ClassMessage({ session, confirmed }: { session: SessionDTO; confirmed: number | null }) {
  const privateApi = usePrivateApi();
  const [text, setText] = useState(''); const [confirm, setConfirm] = useState(false); const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [sent, setSent] = useState('');
  const [key, setKey] = useState(newKey);
  const length = text.trim().length;
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSent(''); setError(undefined);
    if (length < CLASS_MESSAGE_MIN || length > CLASS_MESSAGE_MAX) { setInvalid(true); event.currentTarget.querySelector<HTMLElement>('textarea')?.focus(); return; }
    setConfirm(true);
  }
  async function send() {
    if (busy) return; setBusy(true); setError(undefined);
    try {
      const result = await privateApi.request<ClassMessageResult>(`admin/sessions/${session.id}/message`, { method: 'POST', key, body: { text: text.trim() } });
      setSent(`Recado enviado para ${result.queued} ${result.queued === 1 ? 'aluno' : 'alunos'} por e-mail e no celular (quem ativou).`);
      setText(''); setConfirm(false); setKey(newKey());
    } catch (caught) { setError(caught); } finally { setBusy(false); }
  }
  const none = confirmed === 0;
  return <section className={styles.toolCard} aria-labelledby="class-message-title">
    <h2 id="class-message-title">Enviar recado aos alunos</h2>
    <p>Para avisos rápidos desta aula: troca de horário, levar garrafinha, etc. Chega por e-mail e no celular de quem reservou.</p>
    {sent && <Notice tone="success">{sent}</Notice>}
    <form className="form-stack" onSubmit={review} noValidate>
      <div className="field"><label htmlFor="class-message">Recado</label>
        <textarea id="class-message" className={styles.messageBox} maxLength={CLASS_MESSAGE_MAX} value={text} onChange={event => { setText(event.target.value); setInvalid(false); }} aria-invalid={invalid || undefined} aria-describedby="class-message-help" placeholder="Ex.: Pessoal, hoje a aula começa 10 minutos mais tarde." />
        <p id="class-message-help" className={invalid ? 'field-error' : `hint ${styles.counter}`} data-over={length > CLASS_MESSAGE_MAX || undefined}>{invalid ? `Escreva de ${CLASS_MESSAGE_MIN} a ${CLASS_MESSAGE_MAX} caracteres.` : `${text.length}/${CLASS_MESSAGE_MAX}`}</p>
      </div>
      {none && <p className="hint">Ninguém reservou esta aula ainda: não há quem receber o recado.</p>}
      {error !== undefined && !confirm && (unavailable(error) ? <Notice tone="warning">O envio de recados ainda não está disponível.</Notice> : <ErrorState error={error} />)}
      <div className="actions"><Button type="submit" disabled={none || confirmed === null}><Icon name="message" />Enviar recado</Button></div>
    </form>
    {confirm && <Modal title="Enviar este recado?" onClose={() => setConfirm(false)} busy={busy}>
      <p><strong>{confirmed} {confirmed === 1 ? 'aluno receberá' : 'alunos receberão'}</strong> por e-mail e no celular (quem ativou) o recado da aula de {shortDateTime(session.startsAt, session.timezone)}:</p>
      <blockquote className="muted" style={{ whiteSpace: 'pre-wrap', margin: '0 0 12px' }}>{text.trim()}</blockquote>
      {error !== undefined && (unavailable(error) ? <Notice tone="warning">O envio de recados ainda não está disponível.</Notice> : <ErrorState error={error} />)}
      {error instanceof RequestError && error.ambiguous && !unavailable(error) && <Notice tone="warning">Não sabemos se o recado saiu. Tocar em “Enviar” de novo é seguro: não duplica.</Notice>}
      <div className="actions"><Button busy={busy} onClick={send}>Enviar</Button><Button className="secondary" disabled={busy} onClick={() => setConfirm(false)}>Voltar e editar</Button></div>
    </Modal>}
  </section>;
}

function ClassWaitlist({ session }: { session: SessionV2 }) {
  // With `waitlist` in the class (A2), read the names only when someone is waiting;
  // without it (older backend), try only when the class is full.
  const info = session.waitlist; const fetchNames = info ? info.size > 0 : session.availability <= 0;
  const list = useResource<AdminWaitlistDTO>(fetchNames ? `admin/sessions/${session.id}/waitlist` : null);
  if (!info && !fetchNames) return null;
  if (list.error !== undefined && unavailable(list.error) && !list.data) return null;
  const items = fetchNames ? list.data?.items ?? [] : [];
  return <section className={styles.toolCard} aria-labelledby="class-waitlist-title">
    <h2 id="class-waitlist-title">Lista de espera {!fetchNames || list.data ? `(${items.length})` : ''}</h2>
    <p>Quando abre vaga, todos da lista são avisados ao mesmo tempo. Fica com a vaga quem reservar primeiro.</p>
    {fetchNames && list.loading && !list.data ? <Loading label="Carregando lista de espera…" /> : fetchNames && list.error !== undefined && !list.data ? <ErrorState error={list.error} retry={list.reload} /> :
      !items.length ? <p className="hint">{session.availability > 0 ? 'Ninguém na lista. A aula ainda tem vaga.' : 'Ninguém na lista de espera.'}</p> :
      <ol className={styles.waitRows}>{items.map(item => <li key={item.studentId}><div><strong>{item.studentName}</strong><small className="muted">Entrou em {shortDateTime(item.createdAt, session.timezone)}</small></div><span className={`badge ${item.notifiedAt ? 'positive' : ''}`}>{item.notifiedAt ? `Avisado ${shortDateTime(item.notifiedAt, session.timezone)}` : 'Aguardando vaga'}</span></li>)}</ol>}
    <Button actorExempt className="quiet" onClick={list.reload}><Icon name="refresh" />Atualizar lista</Button>
  </section>;
}
