'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { bikeCreate, instructorCreate, policies, sessionCreate, sessionUpdate, studentCreate, type SessionDTO } from '@/contracts';
import { api, RequestError } from '@/lib/ui/api';
import { allPages, revalidateStudio, useResource, useUnsavedChanges } from '@/lib/ui/hooks';
import { bikeLabelOf, dateInZone, sessionDate, sessionSummary, shiftDate, spotsLabel, STUDIO_TIMEZONE, studioRange, studioToday, shortDateTime, statusLabels, timeLabel, zonedDateTime } from '@/lib/ui/format';
import { whatsappLink } from '@/lib/ui/studio-info';
import { bikeRows } from '@/lib/ui/bike-layout';
import type { Bike, BikeAvailability, Instructor, PageResult, Reservation, Settings, Student } from '@/lib/ui/types';
import { Badge, Button, Empty, ErrorState, Field, focusInvalid, Icon, Loading, Modal, Notice, PageHeading, Pager, SkeletonScreen } from './ui';
import { CancelDialog, InstructorSpot, ReservationRow, Schedule } from './student-screens';
import { useOperations } from './operations';
import { usePrivateApi } from './private-actor';
import { MembershipBadge } from './billing-screens';
import type { AdminPaymentDTO, AsaasConfigDTO, StudentMembershipDTO } from '@/contracts';
import styles from './product.module.css';
import { ClassTools } from './class-tools';

export function AdminHome() {
  // From two hours ago, so a class in progress still shows as "next".
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  useEffect(() => { const now = Date.now(); setRange({ from: new Date(now - 2 * 3600000).toISOString(), to: new Date(now + 30 * 86400000).toISOString() }); }, []);
  const upcoming = useResource<PageResult<SessionDTO>>(range ? `admin/sessions?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : null);
  const pending = useResource<PageResult<AdminPaymentDTO>>('admin/payments?status=pending&limit=100');
  const autoPix = useResource<AsaasConfigDTO>('me/billing/asaas').data?.pixAuto ?? false;
  const settings = useResource<Settings>('admin/settings');
  const [reserve, setReserve] = useState(false);
  const students = useResource<Student[]>(reserve ? 'admin/students' : null, allPages);
  const unconfigured = settings.data ? Object.values(settings.data.policies).filter(policy => policy.mode === 'unconfigured').length : null;
  const classes = (upcoming.data?.items ?? []).filter(session => session.sessionStatus !== 'cancelled' && session.sessionStatus !== 'completed' && Date.parse(session.endsAt) > Date.now());
  const next = classes.find(session => session.sessionStatus === 'published') ?? classes[0];
  const later = classes.filter(session => session !== next).slice(0, 5);
  const pendingCount = pending.data?.items.length ?? 0;
  return <><PageHeading title="Visão geral" description="O que precisa da sua atenção."><Link href="/admin/aulas/nova" className="button">Criar aula</Link></PageHeading>
    {pendingCount > 0 && <Link href="/admin/pagamentos" className={styles.attentionCard}><span className={styles.attentionIcon} aria-hidden="true"><Icon name="card" size={24} /></span><span>{autoPix ? <><strong>{pendingCount} {pendingCount === 1 ? 'pedido aguardando' : 'pedidos aguardando'} pagamento</strong><span>O plano é liberado sozinho quando o aluno paga.</span></> : <><strong>{pendingCount} Pix aguardando confirmação</strong><span>Confira no extrato e libere o plano dos alunos.</span></>}</span><span className={styles.attentionCta}>Conferir<Icon name="arrow" /></span></Link>}
    {pending.error !== undefined && <ErrorState error={pending.error} retry={pending.reload} />}
    {settings.error !== undefined ? <ErrorState error={settings.error} retry={settings.reload} /> : unconfigured !== null && unconfigured > 0 && <Notice tone="warning"><strong>{unconfigured} {unconfigured === 1 ? 'regra precisa' : 'regras precisam'} ser definidas.</strong><p>Sem elas, os alunos podem não conseguir reservar ou cancelar. <Link href="/admin/configuracoes">Definir regras</Link></p></Notice>}
    <section className={styles.nextClass} aria-labelledby="next-class-title">
      {upcoming.loading && !upcoming.data ? <SkeletonScreen /> : upcoming.error !== undefined ? <ErrorState error={upcoming.error} retry={upcoming.reload} /> : next ? <>
        <span className={styles.nextClassLabel}>{Date.parse(next.startsAt) <= Date.now() ? 'Aula acontecendo agora' : 'Próxima aula'}</span>
        <h2 id="next-class-title">{shortDateTime(next.startsAt, next.timezone)} · {next.title}</h2>
        <p>{next.instructor.name} · {next.sessionStatus === 'published' ? `${next.capacity - next.availability} de ${next.capacity} vagas ocupadas` : statusLabels[next.sessionStatus]}</p>
        <div className="actions"><Link href={`/admin/aulas/${next.id}`} className="button" prefetch={true}><Icon name="check" />Ver alunos e presença</Link>{next.sessionStatus === 'published' && <Button className="secondary" onClick={() => setReserve(true)}>Reservar para aluno</Button>}</div>
      </> : <Empty title="Nenhuma aula nos próximos 30 dias." href="/admin/aulas/nova" action="Criar aula">Crie uma aula ou uma série semanal para os alunos reservarem.</Empty>}
    </section>
    {later.length > 0 && <section style={{ marginTop: 32 }}><div className={styles.sectionHeading}><h2>Próximas aulas</h2><Link href="/admin/agenda">Agenda completa<Icon name="arrow" /></Link></div><div className={styles.catalogRows}>{later.map(session => <article key={session.id} className={`${styles.catalogRow} ${styles.catalogRowInline}`}><div><h2>{shortDateTime(session.startsAt, session.timezone)} · {session.title}</h2><p>{session.instructor.name} · {session.sessionStatus === 'published' ? `${session.capacity - session.availability} de ${session.capacity} vagas ocupadas` : statusLabels[session.sessionStatus]}</p></div><div className="actions"><Link className="button secondary" href={`/admin/aulas/${session.id}`}>Ver aula</Link></div></article>)}</div></section>}
    {reserve && next && <AdminReserveDialog sessions={[next]} students={students.data ?? []} initialSession={next.id} loading={students.loading} error={students.error} onClose={() => setReserve(false)} />}
  </>;
}

type CatalogKind = 'students' | 'instructors' | 'bikes';
type CatalogItem = { id: string; version: number; archivedAt: string | null; fullName?: string; contactEmail?: string | null; phone?: string | null; userId?: string | null; invited?: boolean; name?: string; bio?: string | null; label?: string; unavailable?: boolean };
const catalogs = { students: { title: 'Alunos', single: 'aluno', schema: studentCreate }, instructors: { title: 'Instrutores', single: 'instrutor', schema: instructorCreate }, bikes: { title: 'Bicicletas', single: 'bicicleta', schema: bikeCreate } };
const itemName = (item: CatalogItem) => item.fullName ?? item.name ?? item.label ?? item.id;
export function AdminCatalog({ kind }: { kind: CatalogKind }) {
  const privateApi = usePrivateApi();
  const config = catalogs[kind]; const [offset, setOffset] = useState(0); const [search, setSearch] = useState('');
  const term = search.trim();
  const resource = useResource<PageResult<CatalogItem>>(`admin/${kind}?limit=20&offset=${offset}${term ? `&q=${encodeURIComponent(term)}` : ''}`);
  const memberships = useResource<StudentMembershipDTO[]>(kind === 'students' ? 'admin/memberships' : null);
  const membershipOf = (id: string) => memberships.data?.find(row => row.studentId === id)?.membership;
  const [editor, setEditor] = useState<CatalogItem | 'new' | null>(null); const [action, setAction] = useState<{ item: CatalogItem; type: 'archive' | 'restore' | 'invite' | 'unavailable' | 'available' } | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [success, setSuccess] = useState('');
  async function perform() {
    if (!action || busy) return; setBusy(true); setError(undefined);
    if (action.type === 'unavailable' || action.type === 'available') {
      const { item, type } = action;
      try { await privateApi.request(`admin/bikes/${item.id}`, { method: 'PATCH', body: { unavailable: type === 'unavailable' }, version: item.version }); setSuccess(type === 'unavailable' ? `Bike ${itemName(item)} marcada como indisponível. Ela continua no mapa, mas ninguém consegue reservá-la.` : `Bike ${itemName(item)} liberada para reserva.`); setAction(null); revalidateStudio(); }
      catch (error) { setError(error); revalidateStudio(); } finally { setBusy(false); }
      return;
    }
    try { const { item, type } = action; await privateApi.request(`admin/${kind}/${item.id}${type === 'invite' ? '/invite' : ''}`, { method: type === 'archive' ? 'DELETE' : type === 'invite' ? 'POST' : 'PATCH', body: type === 'restore' ? { restore: true } : {}, version: item.version }); setSuccess(type === 'archive' ? 'Cadastro arquivado. O histórico foi preservado.' : type === 'restore' ? 'Cadastro desarquivado. Um novo login é necessário para contas vinculadas.' : 'Convite solicitado ao provedor. A ativação depende da confirmação do e-mail; esta mensagem não comprova entrega.'); setAction(null); revalidateStudio(); }
    catch (error) { setError(error); revalidateStudio(); } finally { setBusy(false); }
  }
  const items = resource.data?.items ?? [];
  return <>
    <PageHeading title={config.title} description={kind === 'students' ? 'Contato e acesso de cada aluno. Arquivar bloqueia a conta e guarda o histórico.' : kind === 'instructors' ? 'Instrutores da agenda. Este cadastro não cria uma conta de acesso.' : 'As bikes do Studio. O número é o que o aluno vê ao escolher a bike.'}>
      <Button onClick={() => { setError(undefined); setEditor('new'); }}>Adicionar {config.single}</Button>
    </PageHeading>
    {success && <Notice tone="success">{success}</Notice>}
    <div className={styles.catalogToolbar}>
      <Field label="Buscar em todos os cadastros" type="search" maxLength={120} value={search} onChange={event => { setSearch(event.target.value); setOffset(0); }} />
      <Button className="secondary" onClick={resource.reload}><Icon name="refresh" />Atualizar</Button>
    </div>
    {resource.loading && <Loading label={resource.data ? 'Atualizando cadastros…' : 'Carregando cadastros…'} />}
    {!resource.loading && (resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : resource.data && !items.length ?
      <Empty icon={kind === 'bikes' ? 'bike' : 'user'} title={term ? 'Nenhum cadastro encontrado.' : 'Nenhum cadastro nesta página.'}>{term ? 'Experimente outro termo de busca.' : 'Use o botão de adicionar ou consulte outra página.'}</Empty> :
      <div className={styles.catalogRows}>{items.map(item => <article className={styles.catalogRow} key={item.id}><div><h2>{kind === 'students' ? <Link href={`/admin/alunos/${item.id}`} prefetch={true}>{itemName(item)}</Link> : itemName(item)}</h2>{kind === 'students' && (() => { const membership = membershipOf(item.id); return membership ? <p><MembershipBadge membership={membership} /></p> : null; })()}<p>{item.archivedAt ? 'Arquivado' : 'Ativo'}{kind === 'bikes' && !item.archivedAt && item.unavailable ? ' · Indisponível para reserva' : ''}{kind === 'students' ? item.userId ? ' · Conta vinculada' : item.invited ? ' · Convite pendente' : ' · Pré-cadastro sem login' : ''}</p>{item.contactEmail && <p>{item.contactEmail}</p>}{item.phone && <p>{item.phone}</p>}{item.bio && <p>{item.bio}</p>}</div><div className="actions"><Button className="secondary" onClick={() => setEditor(item)}>Editar</Button><Button className="quiet" onClick={() => { setError(undefined); setAction({ item, type: item.archivedAt ? 'restore' : 'archive' }); }}>{item.archivedAt ? 'Desarquivar' : 'Arquivar'}</Button>{kind === 'bikes' && !item.archivedAt && <Button className="quiet" onClick={() => { setError(undefined); setAction({ item, type: item.unavailable ? 'available' : 'unavailable' }); }}>{item.unavailable ? 'Liberar para reserva' : 'Marcar indisponível'}</Button>}{kind === 'students' && !item.archivedAt && !item.userId && !item.invited && item.contactEmail && <Button className="quiet" onClick={() => { setError(undefined); setAction({ item, type: 'invite' }); }}>Convidar</Button>}</div></article>)}</div>)}
    {!resource.loading && resource.error === undefined && resource.data && <Pager offset={offset} count={resource.data.items.length} limit={20} onChange={setOffset} />}
    {editor && <CatalogEditor kind={kind} item={editor} onClose={() => setEditor(null)} onSaved={() => { setEditor(null); setSuccess('Cadastro salvo.'); revalidateStudio(); }} />}
    {action && (action.type === 'unavailable' || action.type === 'available') && <Modal title={action.type === 'unavailable' ? `Marcar a bike ${itemName(action.item)} como indisponível?` : `Liberar a bike ${itemName(action.item)} para reserva?`} onClose={() => setAction(null)} busy={busy}><p>{action.type === 'unavailable' ? 'A bike continua aparecendo no mapa das aulas, mas como indisponível: nem alunos nem o admin conseguem reservá-la. Reservas que já existem nela não são canceladas.' : 'A bike volta a poder ser reservada nas aulas em que está no inventário.'}</p>{error !== undefined && <ErrorState error={error} />}<div className="actions"><Button busy={busy} disabled={error instanceof RequestError && error.code === 'VERSION_CONFLICT'} onClick={perform}>{action.type === 'unavailable' ? 'Marcar indisponível' : 'Liberar para reserva'}</Button><Button className="secondary" disabled={busy} onClick={() => setAction(null)}>Voltar à lista</Button></div></Modal>}
    {action && action.type !== 'unavailable' && action.type !== 'available' && <Modal title={`${action.type === 'archive' ? 'Arquivar' : action.type === 'restore' ? 'Desarquivar' : 'Convidar'} ${itemName(action.item)}?`} onClose={() => setAction(null)} busy={busy}><p>{action.type === 'archive' ? kind === 'students' ? 'O acesso será bloqueado e as sessões revogadas. Reservas existentes não serão canceladas automaticamente. O histórico será preservado.' : 'O cadastro ficará indisponível para novas aulas. Dependências ativas podem impedir o arquivamento. O histórico será preservado.' : action.type === 'restore' ? 'O cadastro ficará ativo novamente. Isso não restaura sessões de acesso já revogadas.' : 'Será solicitado um convite ao e-mail de contato. Pré-cadastro não é uma conta e o aluno precisa confirmar o convite.'}</p>{error !== undefined && <><ErrorState error={error} />{error instanceof RequestError && error.ambiguous && <Notice tone="warning">A resposta é incerta. Feche e confira o cadastro atualizado antes de reenviar, especialmente um convite.</Notice>}</>}<div className="actions"><Button className={action.type === 'archive' ? 'danger' : ''} busy={busy} disabled={error instanceof RequestError && (error.ambiguous || error.code === 'VERSION_CONFLICT')} onClick={perform}>{action.type === 'archive' ? 'Confirmar arquivamento' : action.type === 'restore' ? 'Desarquivar' : 'Solicitar convite'}</Button><Button className="secondary" disabled={busy} onClick={() => setAction(null)}>Voltar à lista</Button></div></Modal>}
  </>;
}
function CatalogEditor({ kind, item, onClose, onSaved }: { kind: CatalogKind; item: CatalogItem | 'new'; onClose: () => void; onSaved: () => void }) {
  const privateApi = usePrivateApi();
  const editing = item !== 'new'; const config = catalogs[kind];
  const [values, setValues] = useState<Record<string, string>>({ fullName: editing ? item.fullName ?? '' : '', contactEmail: editing ? item.contactEmail ?? '' : '', phone: editing ? item.phone ?? '' : '', name: editing ? item.name ?? '' : '', bio: editing ? item.bio ?? '' : '', label: editing ? item.label ?? '' : '' });
  const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const input = (key: string) => ({ value: values[key], onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues({ ...values, [key]: event.target.value }), error: fieldErrors[key] });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const body = kind === 'students' ? { fullName: values.fullName, contactEmail: values.contactEmail.trim() || null, phone: values.phone.trim() || null } : kind === 'instructors' ? { name: values.name, bio: values.bio.trim() || null } : { label: values.label };
    const parsed = config.schema.safeParse(body);
    if (!parsed.success) { setFieldErrors(Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), 'Confira o formato e o limite deste campo.']))); focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try { await privateApi.request(`admin/${kind}${editing ? `/${item.id}` : ''}`, { method: editing ? 'PATCH' : 'POST', body: parsed.data, ...(editing ? { version: item.version } : {}) }); onSaved(); }
    catch (error) { setError(error); if (error instanceof RequestError && error.fieldErrors) setFieldErrors(Object.fromEntries(Object.keys(error.fieldErrors).map(key => [key, 'Confira este campo.']))); } finally { setBusy(false); }
  }
  const uncertain = error instanceof RequestError && error.ambiguous;
  return <Modal title={`${editing ? 'Editar' : 'Adicionar'} ${config.single}`} onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit}>{kind === 'students' ? <><Field label="Nome completo" required maxLength={120} autoComplete="off" {...input('fullName')} /><Field label="E-mail de contato (opcional)" type="email" maxLength={254} {...input('contactEmail')} hint="Não altera o e-mail de acesso de uma conta já vinculada." /><Field label="Telefone (opcional)" type="tel" maxLength={32} {...input('phone')} /></> : kind === 'instructors' ? <><Field label="Nome" required maxLength={120} {...input('name')} /><div className="field"><label htmlFor="instructor-bio">Biografia (opcional)</label><textarea id="instructor-bio" maxLength={2000} value={values.bio} onChange={input('bio').onChange} /></div></> : <Field label="Identificador da bicicleta" required maxLength={40} {...input('label')} hint="Use o identificador real do inventário do Studio." />}{error !== undefined && <ErrorState error={error} />}{uncertain && <Notice tone="warning">Ainda não sabemos se este cadastro foi salvo. Feche e confira a lista antes de abrir outra intenção. Não reenvie um novo cadastro sem reconciliar, para evitar duplicidade.</Notice>}<div className="actions"><Button type="submit" busy={busy} disabled={uncertain || error instanceof RequestError && error.code === 'VERSION_CONFLICT'}>Salvar cadastro</Button><Button className="secondary" disabled={busy} onClick={() => { if (uncertain) revalidateStudio(); onClose(); }}>{uncertain ? 'Conferir lista' : 'Descartar e fechar'}</Button></div></form></Modal>;
}

type SessionEditorProps = { session?: SessionDTO; inventory?: BikeAvailability; onClose: () => void; onSaved: (id: string) => void };
export function SessionEditor(props: SessionEditorProps) {
  return props.session ? <ExistingSessionEditor {...props} /> : <CreateSessionEditor onClose={props.onClose} onSaved={props.onSaved} />;
}
// Bikes marked unavailable stay in the inventory but cannot be booked: with them
// selected, the capacity must fit the bookable ones (otherwise the last student
// could reserve a spot with no bike to ride).
function capacityOverAvailableBikes(capacity: number, bikeIds: string[], bikes: Bike[] | undefined) {
  const blocked = (bikes ?? []).filter(bike => bike.unavailable && bikeIds.includes(bike.id)).length;
  const bookable = bikeIds.length - blocked;
  return blocked && Number.isFinite(capacity) && capacity > bookable ? `A capacidade passa das bikes disponíveis selecionadas (${bookable}). Bikes indisponíveis não contam.` : '';
}
function ExistingSessionEditor({ session, inventory, onClose, onSaved }: SessionEditorProps) {
  const privateApi = usePrivateApi();
  const instructors = useResource<Instructor[]>('admin/instructors', allPages); const bikes = useResource<Bike[]>('admin/bikes', allPages);
  // The draft and its version are one snapshot. Background refresh must never
  // rebase old fields onto a newer If-Match; close/reopen is explicit discard.
  const [baseVersion] = useState(session?.version);
  // Wall-clock values in the class timezone (the Studio's), never the device's.
  const zone = session?.timezone ?? classTimezone;
  const [values, setValues] = useState({ title: session?.title ?? '', instructorId: session?.instructor.id ?? '', startsAt: session ? zonedDateTime(session.startsAt, zone) : '', endsAt: session ? zonedDateTime(session.endsAt, zone) : '', timezone: zone, capacity: session ? String(session.capacity) : '', bikeMode: session?.bikeMode ?? '', status: session?.sessionStatus ?? 'draft' });
  const [bikeIds, setBikeIds] = useState(inventory?.items.map(bike => bike.id) ?? []); const [errors, setErrors] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>();
  const set = (key: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setValues({ ...values, [key]: event.target.value });
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const start = zonedInstant(values.startsAt.slice(0, 10), values.startsAt.slice(11, 16), values.timezone);
    const end = zonedInstant(values.endsAt.slice(0, 10), values.endsAt.slice(11, 16), values.timezone);
    const body = { ...values, startsAt: start.iso ?? '', endsAt: end.iso ?? '', capacity: Number(values.capacity), bikeIds };
    const parsed = (session ? sessionUpdate : sessionCreate).safeParse(body);
    const failures: Record<string, string> = {};
    if (start.error) failures.startsAt = start.error;
    if (end.error) failures.endsAt = end.error;
    if (!parsed.success) parsed.error.issues.forEach(issue => { failures[String(issue.path[0])] ??= 'Confira este campo e seus limites.'; });
    if (start.iso && end.iso && Date.parse(end.iso) <= Date.parse(start.iso)) failures.endsAt = 'O fim precisa ser posterior ao início.';
    const overBikes = capacityOverAvailableBikes(Number(values.capacity), bikeIds, bikes.data); if (overBikes) failures.capacity ??= overBikes;
    setErrors(failures); if (!parsed.success || Object.keys(failures).length) { focusInvalid(event.currentTarget); return; }
    setBusy(true); setError(undefined);
    try { const result = await privateApi.request<SessionDTO>(`admin/sessions${session ? `/${session.id}` : ''}`, { method: session ? 'PATCH' : 'POST', body: parsed.data, ...(session ? { version: baseVersion } : {}) }); revalidateStudio(); onSaved(result.id); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  const uncertain = error instanceof RequestError && error.ambiguous;
  return <Modal title={session ? 'Editar aula' : 'Criar aula'} onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit}><Field label="Título" required maxLength={160} value={values.title} onChange={set('title')} error={errors.title} /><div className="field"><label htmlFor="session-instructor">Instrutor</label><select id="session-instructor" required value={values.instructorId} onChange={set('instructorId')} aria-invalid={!!errors.instructorId || undefined} aria-describedby={errors.instructorId ? 'instructor-error' : undefined}><option value="">Selecione um instrutor ativo</option>{instructors.data?.filter(item => !item.archivedAt || item.id === values.instructorId).map(item => <option key={item.id} value={item.id}>{item.name}{item.archivedAt ? ' (arquivado)' : ''}</option>)}</select>{errors.instructorId && <p className="field-error" id="instructor-error">{errors.instructorId}</p>}</div>{instructors.loading && <Loading label="Carregando instrutores…" />}{instructors.error !== undefined && <ErrorState error={instructors.error} retry={instructors.reload} />}<div className="form-grid"><Field label="Início" type="datetime-local" required value={values.startsAt} onChange={set('startsAt')} error={errors.startsAt} /><Field label="Fim" type="datetime-local" required value={values.endsAt} onChange={set('endsAt')} error={errors.endsAt} /></div><p className="hint">Horários no fuso do Studio ({values.timezone === classTimezone ? 'horário de Brasília' : values.timezone}), mesmo que este aparelho esteja em outro fuso.</p><div className="form-grid"><Field label="Capacidade" required type="number" min={1} max={10000} step={1} value={values.capacity} onChange={set('capacity')} error={errors.capacity} /><div className="field"><label htmlFor="bike-mode">Escolha de bicicleta</label><select id="bike-mode" required value={values.bikeMode} onChange={set('bikeMode')}><option value="">Selecione</option><option value="none">Sem escolha na reserva</option><option value="required">Escolha obrigatória</option></select></div></div><fieldset><legend>Bicicletas do inventário desta aula</legend><p className="hint">A publicação exige inventário suficiente mesmo sem escolha de bicicleta. Não retire itens vinculados a reservas históricas.</p>{bikes.loading ? <Loading label="Consultando inventário…" /> : bikes.error !== undefined ? <ErrorState error={bikes.error} retry={bikes.reload} /> : <div className={styles.inventory}>{bikes.data?.filter(item => !item.archivedAt || bikeIds.includes(item.id)).map(bike => <label key={bike.id} className="check-label"><input type="checkbox" checked={bikeIds.includes(bike.id)} onChange={event => setBikeIds(event.target.checked ? [...bikeIds, bike.id] : bikeIds.filter(id => id !== bike.id))} />{bike.label}{bike.archivedAt ? ' (arquivada)' : bike.unavailable ? ' (indisponível)' : ''}</label>)}{!bikes.data?.length && <p>Nenhuma bicicleta cadastrada. <Link href="/admin/bicicletas">Cadastrar inventário</Link></p>}</div>}{errors.bikeIds && <p className="field-error">{errors.bikeIds}</p>}</fieldset><div className="field"><label htmlFor="session-status">Estado da aula</label><select id="session-status" required value={values.status} onChange={set('status')}><option value="draft" disabled={session?.sessionStatus === 'published'}>Rascunho</option><option value="published">Publicada</option>{session?.sessionStatus === 'published' && <option value="completed">Concluída</option>}</select><p className="hint">Publicar depende das políticas e do inventário. Aulas concluídas não podem ser reabertas.</p></div>{error !== undefined && <ErrorState error={error} />}{uncertain && <Notice tone="warning">O resultado é incerto. Confira a agenda antes de reenviar para evitar duplicar uma aula.</Notice>}<div className="actions"><Button type="submit" busy={busy} disabled={uncertain || instructors.loading || bikes.loading || !!instructors.error || !!bikes.error || error instanceof RequestError && error.code === 'VERSION_CONFLICT'}>Salvar aula</Button><Button className="secondary" disabled={busy} onClick={() => { if (uncertain) revalidateStudio(); onClose(); }}>{uncertain ? 'Conferir agenda' : 'Descartar e fechar'}</Button></div></form></Modal>;
}
// Native date/time values are wall-clock values, not instants. Resolve them in
// the class timezone, independently of the administrator's device timezone.
function calendarDay(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const stamp = Date.UTC(year, month - 1, day);
  const parsed = new Date(stamp);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() + 1 === month && parsed.getUTCDate() === day ? stamp / 86400000 : null;
}
function zonedInstant(date: string, time: string, zone: string): { iso?: string; error?: string } {
  const day = calendarDay(date);
  if (day === null || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: 'Informe uma data e um horário válidos.' };
  const wall = day * 86400000 + Number(time.slice(0, 2)) * 3600000 + Number(time.slice(3)) * 60000;
  try {
    const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const parts = (timestamp: number) => Object.fromEntries(format.formatToParts(timestamp).map(part => [part.type, part.value]));
    const wallAt = (timestamp: number) => {
      const p = parts(timestamp);
      return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
    };
    const offsets = new Set<number>();
    for (let hours = -36; hours <= 36; hours += 6) {
      const candidate = wall + hours * 3600000;
      const p = parts(candidate);
      offsets.add(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute)) - candidate);
    }
    const matches = [...offsets].map(offset => wall - offset).filter(candidate => wallAt(candidate) === `${date}T${time}`);
    if (!matches.length) return { error: 'Este horário não existe no fuso da aula por causa da mudança de horário. Escolha outro.' };
    if (matches.length > 1) return { error: 'Este horário ocorre duas vezes no fuso da aula. Escolha outro horário.' };
    return { iso: new Date(matches[0]).toISOString() };
  } catch { return { error: 'O fuso horário da aula não é válido.' }; }
}
const classTimezone = 'America/Sao_Paulo';
const weekdayNames = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
type SeriesResponse = { id: string; occurrenceCount: number; firstStartsAt: string; lastStartsAt: string };
function CreateSessionEditor({ onClose, onSaved }: Pick<SessionEditorProps, 'onClose' | 'onSaved'>) {
  const privateApi = usePrivateApi();
  const instructors = useResource<Instructor[]>('admin/instructors', allPages);
  const bikes = useResource<Bike[]>('admin/bikes', allPages);
  const [values, setValues] = useState({ title: '', instructorId: '', startDate: '', startTime: '', endTime: '', untilDate: '', capacity: '', bikeMode: '', status: 'draft' });
  const [repeat, setRepeat] = useState(false);
  const [bikeIds, setBikeIds] = useState<string[]>([]);
  // Aula nova já vem com a sala inteira (todas as bikes ativas, inclusive a quebrada,
  // que aparece riscada para o aluno) e vagas = bikes reserváveis. Uma vez só.
  const prefilled = useRef(false);
  useEffect(() => {
    if (prefilled.current || !bikes.data) return;
    prefilled.current = true;
    const active = bikes.data.filter(item => !item.archivedAt);
    setBikeIds(active.map(item => item.id));
    const bookable = active.filter(item => !item.unavailable).length;
    if (bookable) setValues(previous => previous.capacity ? previous : { ...previous, capacity: String(bookable) });
  }, [bikes.data]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const seriesIntent = useRef<{ key: string; body: string } | null>(null);
  const [error, setError] = useState<unknown>();
  const [uncertain, setUncertain] = useState(false);
  const set = (key: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setValues(previous => ({ ...previous, [key]: event.target.value }));
    setErrors(previous => ({ ...previous, [key]: '' }));
  };
  async function sendSeries(intent: { key: string; body: string }) {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(undefined);
    try {
      // Retry must use the original serialized body and key, never the current draft.
      const result = await privateApi.request<SeriesResponse>('admin/session-series', { method: 'POST', body: JSON.parse(intent.body), key: intent.key });
      revalidateStudio(); onSaved(result.id);
    } catch (caught) {
      setError(caught);
      setUncertain(caught instanceof RequestError && caught.ambiguous);
    } finally { inFlight.current = false; setBusy(false); }
  }
  const startDay = calendarDay(values.startDate);
  const untilDay = calendarDay(values.untilDate);
  const count = startDay !== null && untilDay !== null && untilDay >= startDay ? Math.floor((untilDay - startDay) / 7) + 1 : null;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || uncertain) return;
    const failures: Record<string, string> = {};
    const start = zonedInstant(values.startDate, values.startTime, classTimezone);
    const end = zonedInstant(values.startDate, values.endTime, classTimezone);
    if (start.error) failures[!values.startDate || calendarDay(values.startDate) === null ? 'startDate' : 'startTime'] = start.error;
    if (end.error) failures[!values.startDate || calendarDay(values.startDate) === null ? 'startDate' : 'endTime'] = end.error;
    if (start.iso && end.iso && Date.parse(end.iso) <= Date.parse(start.iso)) failures.endTime = 'O fim precisa ser posterior ao início.';
    if (repeat) {
      if (untilDay === null) failures.untilDate = 'Informe uma data final válida.';
      else if (startDay !== null && untilDay < startDay) failures.untilDate = 'A data final deve ser igual ou posterior à primeira aula.';
      else if (count !== null && count > 52) failures.untilDate = 'Escolha uma data final que gere no máximo 52 aulas semanais.';
    }
    const base = { title: values.title, instructorId: values.instructorId, timezone: classTimezone, capacity: values.capacity === '' ? NaN : Number(values.capacity), bikeMode: values.bikeMode, bikeIds, status: values.status };
    const single = { ...base, startsAt: start.iso ?? '', endsAt: end.iso ?? '' };
    const parsed = sessionCreate.safeParse(single);
    if (!parsed.success) parsed.error.issues.forEach(issue => { const key = String(issue.path[0]); if (!failures[key]) failures[key] = 'Confira este campo e seus limites.'; });
    const overBikes = capacityOverAvailableBikes(Number(values.capacity), bikeIds, bikes.data); if (overBikes && !failures.capacity) failures.capacity = overBikes;
    setErrors(failures);
    if (Object.keys(failures).length || !parsed.success || instructors.loading || bikes.loading || !!instructors.error || !!bikes.error || !instructors.data?.length) { focusInvalid(event.currentTarget); return; }
    const body = repeat ? { ...base, title: parsed.data.title, startDate: values.startDate, startTime: values.startTime, endDate: values.startDate, endTime: values.endTime, untilDate: values.untilDate } : parsed.data;
    if (repeat) {
      const serialized = JSON.stringify(body);
      if (!seriesIntent.current || seriesIntent.current.body !== serialized) seriesIntent.current = { key: crypto.randomUUID(), body: serialized };
      await sendSeries(seriesIntent.current);
      return;
    }
    inFlight.current = true; setBusy(true); setError(undefined);
    try {
      const result = await privateApi.request<SessionDTO>('admin/sessions', { method: 'POST', body });
      revalidateStudio(); onSaved(result.id);
    } catch (caught) { setError(caught); if (caught instanceof RequestError && caught.ambiguous) setUncertain(true); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const dependenciesUnavailable = instructors.loading || bikes.loading || !!instructors.error || !!bikes.error || !instructors.data?.some(item => !item.archivedAt);
  return <Modal title="Criar aula" onClose={onClose} busy={busy}><form className="form-stack" onSubmit={submit}>
    <Field label="Título" required maxLength={160} value={values.title} onChange={set('title')} error={errors.title} disabled={uncertain} />
    <div className="field"><label htmlFor="new-session-instructor">Instrutor</label><select id="new-session-instructor" required value={values.instructorId} onChange={set('instructorId')} disabled={uncertain} aria-invalid={!!errors.instructorId || undefined} aria-describedby={errors.instructorId ? 'new-instructor-error' : undefined}><option value="">Selecione um instrutor ativo</option>{instructors.data?.filter(item => !item.archivedAt).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>{errors.instructorId && <p id="new-instructor-error" className="field-error">{errors.instructorId}</p>}</div>
    {instructors.loading && <Loading label="Carregando instrutores…" />}{instructors.error !== undefined && <ErrorState error={instructors.error} retry={instructors.reload} />}{!instructors.loading && instructors.error === undefined && instructors.data && !instructors.data.some(item => !item.archivedAt) && <Empty icon="user" title="Nenhum instrutor ativo.">Cadastre ou reative um instrutor antes de criar uma aula.</Empty>}
    <fieldset className="session-dates"><legend>Quando acontece</legend><div className="session-time-groups"><div className="session-time-group"><h3>Data</h3><Field label="Data da aula" type="date" required value={values.startDate} onChange={set('startDate')} error={errors.startDate} disabled={uncertain} /></div><div className="session-time-group"><h3>Horários</h3><div className="form-grid"><Field label="Horário de início" type="time" required step={60} value={values.startTime} onChange={set('startTime')} error={errors.startTime} disabled={uncertain} /><Field label="Horário de fim" type="time" required step={60} value={values.endTime} onChange={set('endTime')} error={errors.endTime} disabled={uncertain} /></div></div></div><p className="hint">Horário de Brasília. A aula precisa terminar no mesmo dia.</p></fieldset>
    <div className="session-repeat"><label className="check-label"><input type="checkbox" checked={repeat} disabled={uncertain} onChange={event => { setRepeat(event.target.checked); setErrors(previous => ({ ...previous, untilDate: '' })); }} />Repetir toda semana</label>{repeat && <><Field label="Repetir até" type="date" required min={values.startDate || undefined} value={values.untilDate} onChange={set('untilDate')} error={errors.untilDate} disabled={uncertain} hint="Data final inclusiva. No máximo 52 aulas; cada ocorrência pode ser editada ou cancelada individualmente." />{startDay !== null && values.startTime && <p className="hint" role="status">Toda {weekdayNames[new Date(startDay * 86400000).getUTCDay()]} às {values.startTime}{values.endTime ? `–${values.endTime}` : ''} ({classTimezone}){count !== null && count <= 52 ? ` · ${count} ${count === 1 ? 'aula' : 'aulas'}` : ''}.</p>}</>}</div>
    <div className="form-grid"><Field label="Capacidade" required type="number" min={1} max={10000} step={1} value={values.capacity} onChange={set('capacity')} error={errors.capacity} disabled={uncertain} /><div className="field"><label htmlFor="new-bike-mode">Escolha de bicicleta</label><select id="new-bike-mode" required value={values.bikeMode} onChange={set('bikeMode')} disabled={uncertain} aria-invalid={!!errors.bikeMode || undefined} aria-describedby={errors.bikeMode ? 'new-bike-mode-error' : undefined}><option value="">Selecione</option><option value="none">Sem escolha na reserva</option><option value="required">Escolha obrigatória</option></select>{errors.bikeMode && <p id="new-bike-mode-error" className="field-error">{errors.bikeMode}</p>}</div></div>
    <fieldset><legend>Bicicletas desta aula</legend><p className="hint">Marque pelo menos uma bike para cada vaga. A mesma bike não pode estar em duas aulas no mesmo horário.</p>{bikes.loading && <Loading label="Carregando bicicletas…" />}{bikes.error !== undefined && <ErrorState error={bikes.error} retry={bikes.reload} />}{!bikes.loading && bikes.error === undefined && bikes.data && !bikes.data.some(item => !item.archivedAt) && <Empty icon="bike" title="Nenhuma bicicleta ativa.">Cadastre bicicletas antes de publicar uma aula.</Empty>}<div className={styles.inventory}>{bikes.data?.filter(item => !item.archivedAt).map(item => <label className="check-label" key={item.id}><input type="checkbox" checked={bikeIds.includes(item.id)} disabled={uncertain} onChange={event => setBikeIds(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))} />{item.label}{item.unavailable ? ' (indisponível)' : ''}</label>)}</div></fieldset>
    <div className="field"><label htmlFor="new-session-status">Estado da aula</label><select id="new-session-status" value={values.status} onChange={set('status')} disabled={uncertain}><option value="draft">Rascunho</option><option value="published">Publicada</option></select></div>
    {error !== undefined && <ErrorState error={error} />}{uncertain && <Notice tone="warning" alert>{repeat ? 'Não sabemos se esta série foi criada. Os campos estão bloqueados; você pode repetir exatamente o mesmo pedido, com a mesma chave, sem criar outra série, ou conferir a agenda.' : 'O resultado da criação é incerto. Confira a agenda antes de criar outra aula; não reenvie para evitar duplicidade.'}</Notice>}
    <div className="actions"><Button type="submit" busy={busy} disabled={uncertain || dependenciesUnavailable}>Salvar aula{repeat ? 's semanais' : ''}</Button>{uncertain && repeat && seriesIntent.current && <Button type="button" busy={busy} onClick={() => void sendSeries(seriesIntent.current!)}>Repetir mesma série</Button>}<Button className="secondary" disabled={busy} onClick={() => { if (uncertain) revalidateStudio(); onClose(); }}>{uncertain ? 'Conferir agenda' : 'Descartar e fechar'}</Button></div>
  </form></Modal>;
}
export function AdminSchedule({ create = false }: { create?: boolean }) {
  const [editor, setEditor] = useState(create);
  const router = useRouter();
  return <><Schedule admin />{editor && <SessionEditor onClose={() => { setEditor(false); if (create) router.push('/admin/agenda'); }} onSaved={id => router.push(`/admin/aulas/${id}`)} />}</>;
}
type Affected = { id: string; name: string; phone: string | null };
export function AdminSessionDetail({ id }: { id: string }) {
  const privateApi = usePrivateApi();
  const resource = useResource<SessionDTO>(`admin/sessions/${id}`); const bikes = useResource<BikeAvailability>(`sessions/${id}/bikes`);
  const students = useResource<Student[]>('admin/students', allPages);
  const [editor, setEditor] = useState(false); const [cancel, setCancel] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [affected, setAffected] = useState<Affected[] | null>(null);
  const session = resource.data; const terminal = session && ['cancelled', 'completed'].includes(session.sessionStatus);
  async function cancelClass() {
    if (!session || busy) return; setBusy(true); setError(undefined);
    try {
      // Who had a seat is captured BEFORE cancelling, to offer a WhatsApp notice afterwards.
      const before = await api<PageResult<Reservation>>(`admin/reservations?sessionId=${id}&limit=100`).catch(() => null);
      await privateApi.request(`admin/sessions/${id}`, { method: 'DELETE', body: {}, version: session.version });
      setAffected((before?.items ?? []).filter(item => item.status === 'confirmed').map(item => { const student = students.data?.find(row => row.id === item.studentId); return { id: item.id, name: student?.fullName ?? 'Aluno', phone: student?.phone ?? null }; }));
      setCancel(false); revalidateStudio();
    } catch (error) { setError(error); resource.reload(); } finally { setBusy(false); }
  }
  if (!session) return resource.error !== undefined ? <><Link className="back-link" href="/admin/agenda">← Agenda do Studio</Link><ErrorState error={resource.error} retry={resource.reload} /></> : <Loading label="Carregando aula…" />;
  const when = shortDateTime(session.startsAt, session.timezone);
  return <><Link className="back-link" href="/admin/agenda">← Agenda do Studio</Link><PageHeading title={session.title} description={sessionSummary(session)}><div className="actions"><Button className="secondary" disabled={terminal || bikes.loading || !!bikes.error} onClick={() => setEditor(true)}>Editar aula</Button><Button className="danger" disabled={terminal} onClick={() => { setError(undefined); setCancel(true); }}>Cancelar aula</Button></div></PageHeading>
    {affected && <Notice tone="success">Aula cancelada. As reservas foram canceladas na mesma operação e as aulas de pacote voltaram para o saldo dos alunos. Os alunos foram avisados automaticamente por e-mail e no celular (quem ativou).</Notice>}
    {affected && affected.length > 0 && <section className={styles.affected} aria-labelledby="affected-title"><h2 id="affected-title">Reforçar pelo WhatsApp (opcional)</h2><ul className={styles.roster}>{affected.map(student => { const link = whatsappLink(student.phone, `Olá ${student.name.split(' ')[0]}, a aula ${session.title} de ${when} foi cancelada pelo Studio. Se você usou crédito de pacote, ele já voltou para o seu saldo.`); return <li key={student.id} className={styles.rosterRow}><div className={styles.rosterName}><strong>{student.name}</strong></div>{link ? <a className="button secondary" href={link} target="_blank" rel="noopener noreferrer">Avisar no WhatsApp</a> : <span className="muted">sem telefone</span>}</li>; })}</ul></section>}
    {terminal && !affected && <Notice>Aula {statusLabels[session.sessionStatus].toLowerCase()}. Ela não pode ser reaberta.</Notice>}
    {resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}
    <SessionStudents session={session} bikes={bikes.data} students={students} manage={!terminal} />
    {!terminal && <ClassTools session={session} />}
    <dl className={styles.details}><div><dt>Situação</dt><dd><Badge status={session.sessionStatus} /></dd></div><div><dt>Escolha de bike</dt><dd>{session.bikeMode === 'required' ? 'Aluno escolhe ao reservar' : 'Sem escolha'}</dd></div>{!showsBikeMap(session, bikes.data) && <div className={styles.detailsWide}><dt>Bikes desta aula</dt><dd>{bikes.loading && !bikes.data ? 'Carregando…' : bikes.error !== undefined ? 'Não foi possível carregar.' : bikes.data?.items.map(bike => bike.unavailable ? `${bike.label} (indisponível)` : bike.label).join(' · ') || 'Nenhuma bike vinculada.'}</dd></div>}</dl>
    {editor && bikes.data && <SessionEditor session={session} inventory={bikes.data} onClose={() => setEditor(false)} onSaved={() => { setEditor(false); revalidateStudio(); }} />}
    {cancel && <Modal title="Cancelar aula e reservas?" onClose={() => setCancel(false)} busy={busy}><p><strong>{session.title}</strong><br />{sessionDate(session)} às {timeLabel(session.startsAt, session.timezone)}</p><p>Todas as reservas desta aula serão canceladas e as aulas de pacote voltam para o saldo dos alunos. A aula não poderá ser reaberta.</p><p>Os alunos são avisados automaticamente por e-mail e, se ativaram, no celular. Depois, se quiser, você também pode avisar cada um pelo WhatsApp.</p>{error !== undefined && <ErrorState error={error} />}{error instanceof RequestError && error.ambiguous && <Notice tone="warning">Não sabemos se a aula foi cancelada. Feche e confira a situação da aula antes de tentar de novo.</Notice>}<div className="actions"><Button className="danger" busy={busy} disabled={error instanceof RequestError && (error.ambiguous || error.code === 'VERSION_CONFLICT')} onClick={cancelClass}>Cancelar aula e reservas</Button><Button className="secondary" disabled={busy} onClick={() => setCancel(false)}>Voltar aos detalhes</Button></div></Modal>}
  </>;
}

// Marks attendance with the reservation version (If-Match) and reports in plain words.
function useAttendance() {
  const privateApi = usePrivateApi();
  const [busy, setBusy] = useState<string | null>(null); const [error, setError] = useState<unknown>(); const [success, setSuccess] = useState('');
  async function mark(reservation: Reservation, status: 'present' | 'absent' | 'unmarked') {
    if (busy) return; setBusy(reservation.id); setError(undefined); setSuccess('');
    try { await privateApi.request(`admin/reservations/${reservation.id}/attendance`, { method: status === 'unmarked' ? 'DELETE' : 'PUT', body: status === 'unmarked' ? {} : { status }, version: reservation.version }); setSuccess(status === 'unmarked' ? 'Marcação removida.' : `Presença registrada: ${status === 'present' ? 'veio' : 'faltou'}.`); revalidateStudio(); }
    catch (error) { setError(error); revalidateStudio(); } finally { setBusy(null); }
  }
  return { busy, error, success, mark, reset: () => { setError(undefined); setSuccess(''); } };
}

// The map needs one bike per student: only classes where the student picks the bike.
function showsBikeMap(session: SessionDTO, bikes?: BikeAvailability) { return session.bikeMode === 'required' && session.sessionStatus !== 'cancelled' && !!bikes?.items.length; }

// Same room drawing the student sees, with who is on each bike. Read only.
function ClassBikeMap({ bikes, riders }: { bikes: BikeAvailability['items']; riders: Map<string, string> }) {
  const seat = (bike: BikeAvailability['items'][number]) => {
    // A bike marked unavailable keeps the reservations it already had: the rider comes first.
    const rider = riders.get(bike.id); const taken = !!rider || (!bike.available && !bike.unavailable);
    const names = rider?.trim().split(/\s+/) ?? [];
    const short = names.length > 1 ? `${names[0]} ${names[names.length - 1][0]}.` : names[0];
    return <li key={bike.id} className={`${styles.seat} ${taken ? styles.seatTaken : bike.unavailable ? styles.seatUnavailable : ''}`} title={rider}><strong><span className="sr-only">Bike </span>{bike.label}</strong>{rider ? <small><span aria-hidden="true">{short}</span><span className="sr-only">{rider}</span></small> : <small>{taken ? 'Ocupada' : bike.unavailable ? 'Indisponível' : 'Livre'}</small>}</li>;
  };
  const rows = bikeRows(bikes); const taken = bikes.filter(bike => riders.has(bike.id) || (!bike.available && !bike.unavailable)).length;
  return <section className={styles.classBikes} aria-labelledby="class-bikes"><h2 id="class-bikes">Bikes ({taken} de {bikes.length} ocupadas)</h2>
    {rows ? <div className={styles.bikeMap}><InstructorSpot />{rows.map((row, index) => <ul className={styles.bikeRow} key={index} aria-label={`Fileira ${index + 1}`}>{row.map(seat)}</ul>)}</div> : <ul className={styles.bikeList}>{bikes.map(seat)}</ul>}
  </section>;
}

// One line per student: Name · Bike · [Veio] [Faltou] · Cancelar.
function SessionStudents({ session, bikes: knownBikes, students, manage = true }: { session: SessionDTO; bikes?: BikeAvailability; students: { data?: Student[]; error?: unknown; reload: () => void }; manage?: boolean }) {
  const list = useResource<PageResult<Reservation>>(`admin/reservations?sessionId=${session.id}&limit=100`);
  const lookup = useResource<BikeAvailability>(!knownBikes && list.data?.items.some(item => item.bikeId && !item.bikeLabel) ? `sessions/${session.id}/bikes` : null);
  const bikes = knownBikes ?? lookup.data; const attendance = useAttendance(); const operations = useOperations();
  const [create, setCreate] = useState(false); const [cancel, setCancel] = useState<Reservation | null>(null);
  const nameOf = (item: Reservation) => students.data?.find(student => student.id === item.studentId)?.fullName ?? 'Aluno';
  const items = [...(list.data?.items ?? [])].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const confirmed = items.filter(item => item.status === 'confirmed'); const cancelled = items.filter(item => item.status === 'cancelled');
  const canReserve = manage && session.sessionStatus === 'published';
  // Attendance only from the class start (the database refuses earlier marks too).
  const notStarted = Date.parse(session.startsAt) > Date.now();
  return <section className={styles.rosterSection} aria-labelledby={`roster-${session.id}`}>
    <div className={styles.sectionHeading}><h2 id={`roster-${session.id}`}>Alunos {list.data ? `(${confirmed.length})` : ''}</h2>{canReserve && <Button onClick={() => setCreate(true)}>Reservar para aluno</Button>}</div>
    {students.error !== undefined && <ErrorState error={students.error} retry={students.reload} />}
    {attendance.error !== undefined && <><ErrorState error={attendance.error} />{attendance.error instanceof RequestError && attendance.error.ambiguous && <Notice tone="warning">Não sabemos se a presença foi salva. Confira a lista atualizada antes de marcar de novo.</Notice>}</>}
    {attendance.success && <Notice tone="success">{attendance.success}</Notice>}
    {notStarted && confirmed.length > 0 && <p className="hint">A presença (“Veio” / “Faltou”) pode ser marcada a partir do início da aula, {shortDateTime(session.startsAt, session.timezone)}.</p>}
    {list.loading && !list.data ? <Loading label="Carregando alunos…" /> : list.error !== undefined ? <ErrorState error={list.error} retry={list.reload} /> : !confirmed.length ? <Empty icon="user" title={canReserve ? 'Nenhum aluno nesta aula ainda.' : 'Nenhum aluno confirmado nesta aula.'}>{canReserve ? 'Use “Reservar para aluno” para marcar alguém.' : undefined}</Empty> :
      <ul className={styles.roster}>{confirmed.map(item => { const name = nameOf(item); const bike = bikeLabelOf(item, bikes?.items); const locked = !!attendance.busy || list.loading || notStarted; return <li key={item.id} className={styles.rosterRow}>
        <div className={styles.rosterName}><strong>{name}</strong>{item.bikeId && <span><Icon name="bike" size={16} />{bike ? `Bike ${bike}` : 'Bike…'}</span>}</div>
        <div className={styles.markButtons} role="group" aria-label={`Presença de ${name}`}>
          <Button className={`secondary ${styles.markPresent}`} aria-pressed={item.attendance === 'present'} disabled={locked} onClick={() => attendance.mark(item, item.attendance === 'present' ? 'unmarked' : 'present')}>{item.attendance === 'present' && <Icon name="check" size={16} />}Veio</Button>
          <Button className={`secondary ${styles.markAbsent}`} aria-pressed={item.attendance === 'absent'} disabled={locked} onClick={() => attendance.mark(item, item.attendance === 'absent' ? 'unmarked' : 'absent')}>Faltou</Button>
        </div>
        {manage && session.sessionStatus === 'published' && <Button className={`quiet ${styles.rosterCancel}`} aria-label={`Cancelar reserva de ${name}`} disabled={!operations.ready || !!operations.busy || operations.intents.some(intent => intent.sessionId === session.id)} onClick={() => setCancel(item)}>Cancelar</Button>}
      </li>; })}</ul>}
    {cancelled.length > 0 && <p className="hint">Cancelaram: {cancelled.map(nameOf).join(', ')}.</p>}
    {knownBikes && showsBikeMap(session, knownBikes) && <ClassBikeMap bikes={knownBikes.items} riders={new Map(confirmed.flatMap(item => item.bikeId ? [[item.bikeId, nameOf(item)] as const] : []))} />}
    {create && <AdminReserveDialog sessions={[session]} students={students.data ?? []} initialSession={session.id} loading={!students.data && students.error === undefined} error={students.error} onClose={() => setCreate(false)} />}
    {cancel && <CancelDialog reservation={{ ...cancel, session }} admin studentName={nameOf(cancel)} onClose={() => setCancel(null)} />}
  </section>;
}

// Sessions shown in admin pickers: two weeks back and two weeks ahead.
function useAdminSessionRange() {
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  useEffect(() => { const today = studioToday(); setRange({ from: studioRange(shiftDate(today, -14)).from, to: studioRange(shiftDate(today, 14)).from }); }, []);
  return useResource<SessionDTO[]>(range ? `admin/sessions?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : null, allPages);
}

export function AdminReservations() {
  const [sessionId, setSessionId] = useState(''); const [studentId, setStudentId] = useState(''); const [history, setHistory] = useState(''); const [offset, setOffset] = useState(0); const [create, setCreate] = useState(false);
  const sessions = useAdminSessionRange(); const students = useResource<Student[]>('admin/students', allPages);
  const query = `admin/reservations?limit=20&offset=${offset}${sessionId ? `&sessionId=${sessionId}` : ''}${studentId ? `&studentId=${studentId}` : ''}${history ? `&history=${history}` : ''}`;
  const list = useResource<PageResult<Reservation>>(query);
  const filters = <><div className="field"><label htmlFor="reservation-student">Aluno</label><select id="reservation-student" value={studentId} onChange={event => { setStudentId(event.target.value); setOffset(0); }}><option value="">Todos</option>{students.data?.map(item => <option key={item.id} value={item.id}>{item.fullName}{item.archivedAt ? ' (arquivado)' : ''}</option>)}</select></div><div className="field"><label htmlFor="reservation-session">Aula (2 semanas antes e depois)</label><select id="reservation-session" value={sessionId} onChange={event => { setSessionId(event.target.value); setOffset(0); }}><option value="">Todas</option>{sessions.data?.map(item => <option key={item.id} value={item.id}>{shortDateTime(item.startsAt, item.timezone)} · {item.title}</option>)}</select></div><div className="field"><label htmlFor="reservation-history">Situação</label><select id="reservation-history" value={history} onChange={event => { setHistory(event.target.value); setOffset(0); }}><option value="">Todas</option><option value="false">Ativas</option><option value="true">Canceladas ou aulas encerradas</option></select></div></>;
  return <section><PageHeading title="Reservas" description="Reservas dos alunos e reservas feitas por você."><Button onClick={() => setCreate(true)}>Reservar para aluno</Button></PageHeading><div className={styles.scheduleTools}>{filters}</div>{students.error !== undefined && <ErrorState error={students.error} retry={students.reload} />}{sessions.error !== undefined && <ErrorState error={sessions.error} retry={sessions.reload} />}{list.loading && <Loading label="Carregando reservas…" />}{list.error !== undefined ? <ErrorState error={list.error} retry={list.reload} /> : list.data && !list.data.items.length ? <Empty icon="ticket" title="Nenhuma reserva neste filtro.">Ajuste os filtros ou veja outra página.</Empty> : list.data?.items.map(item => <div className={styles.reservationGroup} key={item.id}><ReservationRow reservation={item} admin studentName={students.data?.find(student => student.id === item.studentId)?.fullName} /></div>)}{list.data && <Pager offset={offset} count={list.data.items.length} limit={20} onChange={setOffset} />}{create && <AdminReserveDialog sessions={sessions.data ?? []} students={students.data ?? []} initialSession={sessionId} loading={sessions.loading || students.loading} error={sessions.error ?? students.error} onClose={() => setCreate(false)} />}</section>;
}
export function AdminReserveDialog({ sessions, students, initialSession, initialStudent = '', onClose, loading, error }: { sessions: SessionDTO[]; students: Student[]; initialSession: string; initialStudent?: string; onClose: () => void; loading: boolean; error?: unknown }) {
  const [sessionId, setSessionId] = useState(initialSession); const [studentId, setStudentId] = useState(initialStudent); const [bikeId, setBikeId] = useState(''); const operations = useOperations();
  const session = sessions.find(item => item.id === sessionId); const inventory = useResource<BikeAvailability>(session?.bikeMode === 'required' ? `sessions/${sessionId}/bikes` : null);
  const unresolved = operations.intents.some(item => item.sessionId === sessionId);
  async function submit(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!session || !studentId || unresolved) return; await operations.run({ action: 'admin.reserve', sessionId, studentId, ...(session.bikeMode === 'required' ? { bikeId } : {}) }); onClose(); }
  return <Modal title="Reservar para um aluno" onClose={onClose} busy={!!operations.busy}><form className="form-stack" onSubmit={submit}><p>As vagas e as regras do Studio continuam valendo.</p>{loading && <Loading />}{error !== undefined && <ErrorState error={error} />}<div className="field"><label htmlFor="on-behalf-student">Aluno ativo</label><select id="on-behalf-student" required value={studentId} onChange={event => setStudentId(event.target.value)}><option value="">Selecione</option>{students.filter(item => !item.archivedAt).map(item => <option key={item.id} value={item.id}>{item.fullName}</option>)}</select></div><div className="field"><label htmlFor="on-behalf-session">Aula publicada</label><select id="on-behalf-session" required value={sessionId} onChange={event => { setSessionId(event.target.value); setBikeId(''); }}><option value="">Selecione</option>{sessions.filter(item => item.sessionStatus === 'published' && Date.parse(item.endsAt) > Date.now()).map(item => <option key={item.id} value={item.id}>{shortDateTime(item.startsAt, item.timezone)} · {item.title} · {spotsLabel(item.availability)}</option>)}</select></div>{session?.bikeMode === 'required' && <div className="field"><label htmlFor="on-behalf-bike">Bicicleta disponível</label>{inventory.loading ? <Loading /> : inventory.error !== undefined ? <ErrorState error={inventory.error} retry={inventory.reload} /> : <select id="on-behalf-bike" required value={bikeId} onChange={event => setBikeId(event.target.value)}><option value="">Selecione</option>{inventory.data?.items.filter(item => item.available).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select>}</div>}{unresolved && <Notice tone="warning">Há uma reserva desta aula sem resposta. Feche e toque em “Verificar situação”.</Notice>}<Button type="submit" busy={!!operations.busy} disabled={!operations.ready || unresolved || loading || !!error || !session || session.sessionStatus !== 'published' || !studentId || session.availability < 1 || session.bikeMode === 'required' && (!bikeId || inventory.loading || !!inventory.error)}>Confirmar reserva para aluno</Button></form></Modal>;
}

export function AdminAttendance() {
  const [sessionId, setSessionId] = useState(''); const touched = useRef(false);
  const sessions = useAdminSessionRange(); const students = useResource<Student[]>('admin/students', allPages);
  const options = (sessions.data ?? []).filter(item => item.sessionStatus === 'published' || item.sessionStatus === 'completed');
  // Today's class, or else the last one that already started.
  useEffect(() => {
    if (touched.current || sessionId || !sessions.data) return;
    const eligible = sessions.data.filter(item => item.sessionStatus === 'published' || item.sessionStatus === 'completed');
    const today = studioToday(); const now = Date.now();
    const pick = eligible.find(item => dateInZone(item.startsAt, STUDIO_TIMEZONE) === today) ?? [...eligible].reverse().find(item => Date.parse(item.startsAt) <= now);
    if (pick) setSessionId(pick.id);
  }, [sessions.data, sessionId]);
  const selected = options.find(item => item.id === sessionId);
  return <><PageHeading title="Presenças" description="Marque quem veio e quem faltou." /><div className={styles.attendancePicker}><div className="field"><label htmlFor="attendance-session">Selecione uma aula</label><select id="attendance-session" value={sessionId} onChange={event => { touched.current = true; setSessionId(event.target.value); }}><option value="">Selecione</option>{options.map(item => <option key={item.id} value={item.id}>{shortDateTime(item.startsAt, item.timezone)} · {item.title}{item.sessionStatus === 'completed' ? ' (concluída)' : ''}</option>)}</select></div></div>{sessions.loading && !sessions.data && <Loading label="Carregando aulas…" />}{sessions.error !== undefined && <ErrorState error={sessions.error} retry={sessions.reload} />}{selected ? <SessionStudents key={selected.id} session={selected} students={students} manage={false} /> : !sessions.loading && <Empty icon="check" title="Escolha uma aula para marcar presença.">Aparecem as aulas das duas últimas semanas e das próximas duas.</Empty>}</>;
}

const policyCopy = {
  bookingWindow: { title: 'Janela de reserva', description: 'Antecedência mínima e alcance máximo, em minutos. Sem valor implícito.' },
  cancellation: { title: 'Cancelamento', description: 'Antecedência mínima para cancelar uma reserva, em minutos.' },
  eligibility: { title: 'Limite de reservas ativas', description: 'Reservas em aulas publicadas. Não representa crédito, plano ou pagamento.' },
  adminOnBehalf: { title: 'Ações em nome do aluno', description: 'Permite ou nega reserva e cancelamento administrativo sem ignorar as demais regras.' },
};
type PolicyKey = keyof typeof policyCopy;
type PolicyDraft = Record<PolicyKey, { mode: 'unconfigured' | 'unrestricted' | 'restricted'; minNoticeMinutes: string; maxAdvanceMinutes: string; maxActiveReservations: string }>;
function policyDraft(settings: Settings): PolicyDraft { return Object.fromEntries(Object.entries(settings.policies).map(([key, policy]) => [key, { mode: policy.mode, minNoticeMinutes: 'minNoticeMinutes' in policy ? String(policy.minNoticeMinutes) : '', maxAdvanceMinutes: 'maxAdvanceMinutes' in policy ? String(policy.maxAdvanceMinutes) : '', maxActiveReservations: 'maxActiveReservations' in policy ? String(policy.maxActiveReservations) : '' }])) as PolicyDraft; }
export function AdminSettings() {
  const privateApi = usePrivateApi();
  const resource = useResource<Settings>('admin/settings'); const [draft, setDraft] = useState<PolicyDraft | null>(null); const [version, setVersion] = useState(0); const [confirm, setConfirm] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [saved, setSaved] = useState(false); const [validation, setValidation] = useState('');
  const settings = resource.data;
  useUnsavedChanges(!!draft);
  if (!settings) return resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading label="Carregando políticas…" />;
  const values = draft ?? policyDraft(settings);
  const update = (key: PolicyKey, field: keyof PolicyDraft[PolicyKey], value: string) => { if (!draft) setVersion(settings.version); setDraft({ ...values, [key]: { ...values[key], [field]: value } }); setSaved(false); setValidation(''); };
  const body = Object.fromEntries((Object.keys(policyCopy) as PolicyKey[]).map(key => {
    const value = values[key];
    return [key, value.mode !== 'restricted' ? { mode: value.mode } : key === 'bookingWindow' ? { mode: value.mode, minNoticeMinutes: value.minNoticeMinutes === '' ? NaN : Number(value.minNoticeMinutes), maxAdvanceMinutes: value.maxAdvanceMinutes === '' ? NaN : Number(value.maxAdvanceMinutes) } : key === 'cancellation' ? { mode: value.mode, minNoticeMinutes: value.minNoticeMinutes === '' ? NaN : Number(value.minNoticeMinutes) } : key === 'eligibility' ? { mode: value.mode, maxActiveReservations: value.maxActiveReservations === '' ? NaN : Number(value.maxActiveReservations) } : { mode: value.mode, allowed: false }];
  }));
  function review(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!policies.safeParse(body).success) { setValidation('Confira os limites. O alcance máximo da reserva deve ser maior ou igual à antecedência mínima. Todos os números restritos precisam ser explícitos.'); return; } setError(undefined); setConfirm(true); }
  async function save() { if (busy) return; setBusy(true); setError(undefined); try { await privateApi.request('admin/settings', { method: 'PATCH', body: { policies: body }, version }); setConfirm(false); setDraft(null); setSaved(true); revalidateStudio(); } catch (error) { setError(error); } finally { setBusy(false); } }
  return <><PageHeading title="Políticas do Studio" description="Decisões explícitas de operação. Nenhum prazo, limite ou autorização é presumido." />{saved && <Notice tone="success">Políticas salvas.</Notice>}{resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}<Notice tone="warning">“Não configurada” bloqueia as ações dependentes. “Sem restrição” é uma decisão explícita, não um valor padrão. Configure as regras aprovadas pelo Studio antes de publicar a agenda.</Notice><form onSubmit={review}>{(Object.keys(policyCopy) as PolicyKey[]).map(key => <section key={key} className={styles.policyRow}><div><h2>{policyCopy[key].title}</h2><p>{policyCopy[key].description}</p></div><div className="form-stack"><div className="field"><label htmlFor={`policy-${key}`}>Decisão<span className="sr-only">: {policyCopy[key].title}</span></label><select id={`policy-${key}`} value={values[key].mode} onChange={event => update(key, 'mode', event.target.value)}><option value="unconfigured">Não configurada</option><option value="unrestricted">Sem restrição{key === 'adminOnBehalf' ? ' (permitir)' : ''}</option><option value="restricted">{key === 'adminOnBehalf' ? 'Negar ações em nome do aluno' : 'Com restrição explícita'}</option></select></div>{values[key].mode === 'restricted' && <>{(key === 'bookingWindow' || key === 'cancellation') && <Field label="Antecedência mínima (minutos)" type="number" required min={0} max={5256000} step={1} value={values[key].minNoticeMinutes} onChange={event => update(key, 'minNoticeMinutes', event.target.value)} />}{key === 'bookingWindow' && <Field label="Alcance máximo (minutos)" type="number" required min={0} max={5256000} step={1} value={values[key].maxAdvanceMinutes} onChange={event => update(key, 'maxAdvanceMinutes', event.target.value)} />}{key === 'eligibility' && <Field label="Máximo de reservas ativas" type="number" required min={1} max={10000} step={1} value={values[key].maxActiveReservations} onChange={event => update(key, 'maxActiveReservations', event.target.value)} />}{key === 'adminOnBehalf' && <p className="hint">As ações em nome dos alunos serão negadas. CRUD de agenda e cancelamento da aula continuam disponíveis.</p>}</>}</div></section>)}{validation && <Notice tone="danger" alert>{validation}</Notice>}<div className="actions"><Button type="submit" disabled={!draft || busy}>Revisar e salvar políticas</Button>{draft && <Button className="secondary" disabled={busy} onClick={() => { setDraft(null); setError(undefined); resource.reload(); }}>Descartar edição e recarregar</Button>}</div>{draft && <p className="hint">Existem alterações não salvas. Versão da edição: {version}.</p>}</form>{confirm && <Modal title="Aplicar estas políticas?" onClose={() => setConfirm(false)} busy={busy}><p>As novas regras passam a valer nas próximas operações validadas pelo servidor. O objeto completo será salvo usando a versão {version}.</p><ul>{(Object.keys(policyCopy) as PolicyKey[]).map(key => <li key={key}>{policyCopy[key].title}: <strong>{values[key].mode === 'unconfigured' ? 'não configurada' : values[key].mode === 'unrestricted' ? 'sem restrição' : key === 'adminOnBehalf' ? 'negar' : 'restrição explícita'}</strong></li>)}</ul>{error !== undefined && <ErrorState error={error} />}{error instanceof RequestError && error.ambiguous && <Notice tone="warning">Não sabemos se as políticas foram salvas. Feche e descarte a edição para consultar a versão atual antes de repetir.</Notice>}<div className="actions"><Button busy={busy} disabled={error instanceof RequestError && (error.ambiguous || error.code === 'VERSION_CONFLICT')} onClick={save}>Aplicar políticas</Button><Button className="secondary" disabled={busy} onClick={() => setConfirm(false)}>Voltar à edição</Button></div></Modal>}</>;
}
