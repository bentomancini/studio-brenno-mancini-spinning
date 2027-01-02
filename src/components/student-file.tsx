'use client';
// Admin → Alunos → ficha: contact, plan/credits, payments, recent reservations,
// quick actions and "Anonimizar (LGPD)" with a typed confirmation.
import Link from 'next/link';
import { useState } from 'react';
import type { StudentMembershipDTO } from '@/contracts';
import { formatCents } from '@/lib/pix';
import { RequestError } from '@/lib/ui/api';
import { allPages, revalidateStudio, useResource, useSettled } from '@/lib/ui/hooks';
import { sessionDate, shortDateTime, STUDIO_TIMEZONE, timeLabel } from '@/lib/ui/format';
import { whatsappLink } from '@/lib/ui/studio-info';
import type { PageResult, Reservation, Student } from '@/lib/ui/types';
import { ANONYMIZE_CONFIRMATION, type AdminPaymentV2 } from '@/lib/ui/types-v2';
import { Badge, Button, Empty, ErrorState, Field, Icon, Loading, Modal, Notice, PageHeading } from './ui';
import { usePrivateApi } from './private-actor';
import { MembershipBadge } from './billing-screens';
import { SharedSummary } from './shared-classes';
import { ManualPaymentDialog, PaymentExtraLine, PaymentStatusBadge, VoidPaymentDialog } from './payment-tools';
import { AdminReserveDialog, useAdminSessionRange } from './admin-screens';
import product from './product.module.css';
import styles from './v2.module.css';

const dateOnly = (value: string) => new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
const unavailable = (error: unknown) => error instanceof RequestError && error.code !== 'ANONYMIZE_AUTH_FAILED' && (error.status === 404 || error.status === 501 || error.status === 503);

export function StudentFile({ id }: { id: string }) {
  const { finance } = usePrivateApi(); // A teacher sees the contact and the bookings, not the plan nor the payments.
  const resource = useResource<Student>(`admin/students/${id}`);
  const memberships = useResource<StudentMembershipDTO[]>(finance ? 'admin/memberships' : null);
  const payments = useResource<AdminPaymentV2[]>(finance ? 'admin/payments' : null, allPages);
  const reservations = useResource<PageResult<Reservation>>(`admin/reservations?studentId=${id}&limit=10`);
  const [dialog, setDialog] = useState<'payment' | 'reserve' | 'anonymize' | null>(null); const [voiding, setVoiding] = useState<AdminPaymentV2 | null>(null); const upcoming = useAdminSessionRange(dialog === 'reserve');
  const [success, setSuccess] = useState('');
  const student = resource.data; const ready = useSettled(resource, reservations, ...(finance ? [memberships, payments] : []));
  if (!student || !ready) return resource.error !== undefined ? <><Link className="back-link" href="/admin/alunos">← Alunos</Link><ErrorState error={resource.error} retry={resource.reload} /></> : <Loading label="Carregando ficha…" />;
  const membership = memberships.data?.find(row => row.studentId === id)?.membership;
  const own = (payments.data ?? []).filter(payment => payment.studentId === id);
  const first = student.fullName.split(' ')[0];
  const whatsapp = whatsappLink(student.phone, `Olá ${first}! Aqui é do Sprint Club Holambra.`);
  const done = (message: string) => { setDialog(null); setVoiding(null); setSuccess(message); revalidateStudio(); };
  return <>
    <Link className="back-link" href="/admin/alunos">← Alunos</Link>
    <PageHeading title={student.fullName} description={student.archivedAt ? 'Cadastro arquivado.' : student.userId ? 'Este aluno já usa o app.' : student.invited ? 'Convite enviado, falta o aluno confirmar.' : 'Este aluno ainda não usa o app.'}>
      <div className="actions">
        {finance && !student.archivedAt && <Button onClick={() => { setSuccess(''); setDialog('payment'); }}><Icon name="card" />Registrar pagamento</Button>}
        {!student.archivedAt && <Button className={finance ? 'secondary' : ''} onClick={() => { setSuccess(''); setDialog('reserve'); }}><Icon name="ticket" />Reservar para aluno</Button>}
        {whatsapp && <a className="button secondary" href={whatsapp} target="_blank" rel="noopener noreferrer"><Icon name="message" />WhatsApp</a>}
      </div>
    </PageHeading>
    {success && <Notice tone="success">{success}</Notice>}
    {resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}
    <div className={styles.fileGrid}>
      <section className={styles.fileSection} aria-labelledby="file-contact"><h2 id="file-contact">Dados</h2>
        <dl className={product.details}><div><dt>E-mail</dt><dd>{student.contactEmail ?? 'Não informado'}</dd></div><div><dt>Telefone</dt><dd>{student.phone ?? 'Não informado'}</dd></div><div><dt>Situação</dt><dd>{student.archivedAt ? `Arquivado em ${dateOnly(student.archivedAt)}` : 'Ativo'}</dd></div></dl>
      </section>
      {finance && <section className={styles.fileSection} aria-labelledby="file-plan"><h2 id="file-plan">Plano e aulas restantes</h2>
        {membership ? <><p><MembershipBadge membership={membership} /></p>{membership.pausedUntil && <Notice tone="warning">Reservas pausadas até {shortDateTime(membership.pausedUntil, STUDIO_TIMEZONE)}: 3 faltas sem cancelar no mesmo mês. Para liberar antes, abra uma dessas aulas e desmarque “Faltou”.</Notice>}<SharedSummary shared={membership.shared} /></> : memberships.error !== undefined ? <ErrorState error={memberships.error} retry={memberships.reload} /> : <Loading />}
      </section>}
    </div>
    {finance && <section style={{ marginTop: 32 }} aria-labelledby="file-payments"><div className={product.sectionHeading}><h2 id="file-payments">Pagamentos</h2></div>
      {payments.loading && !payments.data ? <Loading label="Carregando pagamentos…" /> : payments.error !== undefined && !payments.data ? <ErrorState error={payments.error} retry={payments.reload} /> : !own.length ? <p className="muted">Nenhum pagamento ainda.</p> :
        <div className={product.catalogRows}>{own.map(item => <article key={item.id} className={`${product.catalogRow} ${item.status === 'voided' ? styles.voided : ''}`}><div><PaymentStatusBadge status={item.status} /><h2 style={{ marginTop: 8 }}>{item.planName}</h2><p>{formatCents(item.amountCents)} · {dateOnly(item.createdAt)}{item.status === 'paid' && item.expiresAt ? ` · válido até ${dateOnly(item.expiresAt)}` : ''}{item.status === 'paid' && item.kind === 'credits' ? ` · ${item.creditsLeft} de ${item.classCredits} aulas${item.creditsShared ? `, ${item.creditsShared} com outras pessoas` : ''}` : ''}</p><PaymentExtraLine payment={item} /></div>{item.status === 'paid' && <div className="actions"><Button className="quiet" aria-label={`Desfazer pagamento de ${item.planName}`} onClick={() => { setSuccess(''); setVoiding({ ...item, studentName: student.fullName }); }}>Desfazer</Button></div>}</article>)}</div>}
    </section>}
    <section style={{ marginTop: 32 }} aria-labelledby="file-reservations"><div className={product.sectionHeading}><h2 id="file-reservations">Reservas recentes</h2><Link href="/admin/reservas">Todas as reservas<Icon name="arrow" /></Link></div>
      {reservations.loading && !reservations.data ? <Loading label="Carregando reservas…" /> : reservations.error !== undefined ? <ErrorState error={reservations.error} retry={reservations.reload} /> : !reservations.data?.items.length ? <Empty icon="ticket" title="Nenhuma reserva ainda." /> :
        <ul className={product.roster}>{reservations.data.items.map(item => <li key={item.id} className={product.rosterRow}><div className={product.rosterName}><Link href={`/admin/aulas/${item.sessionId}`}><strong>{item.session.title}</strong></Link><span>{sessionDate(item.session)} · {timeLabel(item.session.startsAt, item.session.timezone)}{item.bikeLabel ? ` · Bike ${item.bikeLabel}` : ''}</span></div><div className="actions" style={{ marginTop: 0 }}><Badge status={item.status} />{item.attendance !== 'unmarked' && <Badge status={item.attendance} />}</div></li>)}</ul>}
    </section>
    {student.erasurePending ? <section className={styles.danger} aria-labelledby="file-lgpd"><h2 id="file-lgpd">Falta concluir a exclusão</h2><p>O nome, o e-mail e o telefone já foram apagados do Studio e o acesso está bloqueado. Falta apagar o e-mail de login.</p><Button className="danger" onClick={() => { setSuccess(''); setDialog('anonymize'); }}>Concluir exclusão</Button></section> : !student.archivedAt || student.fullName !== 'Aluno removido' ? <section className={styles.danger} aria-labelledby="file-lgpd"><h2 id="file-lgpd">Apagar os dados do aluno</h2><p>Use só se o aluno pediu para apagar a conta. O nome vira “Aluno removido”, e-mail e telefone são apagados e o acesso é bloqueado. Pagamentos e reservas ficam guardados sem o nome, por obrigação fiscal. Não dá para desfazer.</p><Button className="danger" onClick={() => { setSuccess(''); setDialog('anonymize'); }}>Apagar os dados</Button></section> : null}
    {dialog === 'payment' && <ManualPaymentDialog initialStudent={{ id: student.id, fullName: student.fullName }} onClose={() => setDialog(null)} onDone={done} />}
    {dialog === 'reserve' && <AdminReserveDialog sessions={upcoming.data ?? []} students={[student]} initialSession="" initialStudent={student.id} loading={!upcoming.data && upcoming.error === undefined} error={upcoming.error} onClose={() => { setDialog(null); reservations.reload(); }} />}
    {dialog === 'anonymize' && <AnonymizeDialog student={student} onClose={() => setDialog(null)} onDone={() => { done('Dados do aluno apagados. Ele não consegue mais entrar no app.'); resource.reload(); }} />}
    {voiding && <VoidPaymentDialog payment={voiding} onClose={() => setVoiding(null)} onDone={done} />}
  </>;
}

function AnonymizeDialog({ student, onClose, onDone }: { student: Student; onClose: () => void; onDone: () => void }) {
  const privateApi = usePrivateApi();
  const [typed, setTyped] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  const ready = typed.trim().toUpperCase() === 'APAGAR';
  async function submit() {
    if (!ready || busy) return; setBusy(true); setError(undefined);
    try { await privateApi.request<{ anonymized: true }>(`admin/students/${student.id}/anonymize`, { method: 'POST', body: { confirm: ANONYMIZE_CONFIRMATION }, version: student.version }); onDone(); }
    catch (caught) { setError(caught); revalidateStudio(); } finally { setBusy(false); }
  }
  return <Modal title={`Apagar os dados de ${student.fullName}?`} onClose={onClose} busy={busy}>
    <Notice tone="danger">Isto apaga nome, e-mail e telefone de {student.fullName} e bloqueia o acesso ao app. Não dá para desfazer.</Notice>
    <p>Pagamentos e reservas continuam guardados, sem o nome, por obrigação fiscal.</p>
    <Field label="Digite APAGAR para confirmar" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={typed} onChange={event => setTyped(event.target.value)} />
    {error !== undefined && (unavailable(error) ? <Notice tone="warning">Ainda não dá para apagar os dados por aqui.</Notice> : <ErrorState error={error} />)}
    <div className="actions"><Button className="danger" busy={busy} disabled={!ready} onClick={submit}>Sim, apagar os dados</Button><Button className="secondary" disabled={busy} onClick={onClose}>Cancelar</Button></div>
  </Modal>;
}
