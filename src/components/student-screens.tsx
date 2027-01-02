'use client';
import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import type { MembershipDTO, SessionDTO, StudentBillingDTO } from '@/contracts';
import { profileUpdate } from '@/contracts';
import { api, bookingWindowReason, RequestError, studentReason } from '@/lib/ui/api';
import { unsubscribeThisDevice } from '@/lib/ui/push';
import { allPages, revalidateStudio, useResource, useSettled, useUnsavedChanges } from '@/lib/ui/hooks';
import { bikeLabelOf, dateInZone, dateLabel, dayMonth, isStudioDay, sessionDate, sessionSummary, shiftDate, shortDateTime, STUDIO_TIMEZONE, studioNoon, studioRange, studioToday, timeLabel, weekStart } from '@/lib/ui/format';
import { downloadIcs, googleCalendarUrl } from '@/lib/ui/calendar';
import { bikeRows } from '@/lib/ui/bike-layout';
import type { BikeAvailability, PageResult, Profile, Reservation } from '@/lib/ui/types';
import { Badge, Button, Empty, ErrorState, Field, focusInvalid, Icon, Loading, Modal, Notice, PageHeading, Pager, SkeletonScreen } from './ui';
import { clearIntents, useOperations } from './operations';
import { usePrivateApi } from './private-actor';
import { PlanCallout } from './billing-screens';
import { StudioContact, TalkToStudio } from './studio-contact';
import { NotificationSettings, PushInvite } from './notification-settings';
import styles from './product.module.css';
import v2 from './v2.module.css';
import { WaitlistPanel } from './waitlist';
import { waitlistApplies } from '@/lib/ui/extras';
import type { PublicInfoDTO, SessionV2 } from '@/lib/ui/types-v2';
import { YourData } from './your-data';

/** Why this class cannot be booked, in the words of the student. */
function refusal(session: SessionV2, membership?: MembershipDTO, info?: PublicInfoDTO) {
  return session.allowedActions.reasonCode === 'BOOKING_WINDOW' ? bookingWindowReason(session.startsAt, session.timezone, info?.policies.bookingMaxAdvanceMinutes) : studentReason(session.allowedActions.reasonCode, membership);
}
/** Refusals that depend on the plan: the screen also reads it, to say more. */
const aboutPlan = (session?: SessionDTO) => ['PLAN_REQUIRED', 'ABSENCE_PAUSE'].includes(session?.allowedActions.reasonCode ?? '');
/** The deadline is over: the app no longer cancels, the Studio may. */
function CancelClosed({ session }: { session: SessionDTO }) {
  return <>O prazo para cancelar pelo app terminou. Se não puder vir, <TalkToStudio text={`Olá! Não vou conseguir ir à aula ${session.title} de ${shortDateTime(session.startsAt, session.timezone)}.`}>fale com o Studio</TalkToStudio>.</>;
}

function SessionRow({ session, admin = false, membership, info }: { session: SessionV2; admin?: boolean; membership?: MembershipDTO; info?: PublicInfoDTO }) {
  const own = session.myReservation?.status === 'confirmed'; const waiting = !admin && waitlistApplies(session);
  const canReserve = !admin && !own && !waiting && session.allowedActions.reserve;
  const reason = !admin && !own && !waiting && !session.allowedActions.reserve ? refusal(session, membership, info) : '';
  return <article className={`${styles.sessionRow} ${reason ? styles.withReason : ''}`}><div><time className={styles.time} dateTime={session.startsAt}>{timeLabel(session.startsAt, session.timezone)}</time><p>{session.durationMinutes} min</p></div><div><h3><Link href={`/${admin ? 'admin' : 'aluno'}/aulas/${session.id}`} prefetch={true}>{session.title}</Link></h3><p>{session.instructor.name}</p><div className={styles.rowMeta}>{session.sessionStatus !== 'published' && <Badge status={session.sessionStatus} />}{own && <Badge status="confirmed" />}{waiting && <span className={`badge warning ${v2.waitBadge}`}>{session.waitlist!.joined ? 'Na lista de espera' : 'Lotada · lista de espera'}</span>}</div></div><div>{session.sessionStatus === 'published' && (session.availability > 0
            ? <><strong className="number">{session.availability}</strong> <span className="muted">{session.availability === 1 ? 'vaga livre · a última!' : 'vagas livres'}</span><p>de {session.capacity}</p></>
            : <><strong>Lotada</strong> <span className="muted">sem vagas</span><p>{session.capacity} de {session.capacity}</p></>)}</div>{reason && <small className={styles.rowReason}>{reason}</small>}<Link className={`button ${canReserve ? '' : 'secondary'}`} href={`/${admin ? 'admin' : 'aluno'}/aulas/${session.id}`} prefetch={true}>{canReserve ? 'Reservar' : 'Ver aula'}<Icon name="chevron-right" /></Link></article>;
}


export function StudentHome() {
  const profile = useResource<Profile>('me'); const reservations = useResource<Reservation[]>('me/reservations?history=false', allPages);
  const history = useResource<PageResult<Reservation>>('me/reservations?history=true&limit=3');
  // The plan card sits above the next class: both appear together.
  const billing = useResource<StudentBillingDTO>('me/billing'); const ready = useSettled(billing, reservations);
  const next = reservations.data?.filter(item => new Date(item.session.startsAt).getTime() >= Date.now()).sort((a, b) => a.session.startsAt.localeCompare(b.session.startsAt))[0];
  return <><PageHeading title={profile.data ? `Olá, ${profile.data.fullName.split(' ')[0]}.` : 'Seu Studio'} description="Veja sua próxima aula ou reserve uma nova." />{profile.error !== undefined && <ErrorState error={profile.error} retry={profile.reload} />}{!ready ? <SkeletonScreen /> : <><PlanCallout data={billing.data} /><div className={styles.welcome}><section><h2>Sua próxima aula</h2>{reservations.loading && !reservations.data ? <SkeletonScreen /> : reservations.error !== undefined ? <ErrorState error={reservations.error} retry={reservations.reload} /> : next ? <><NextReservation reservation={next} /><Link href="/aluno/agenda" className={`button ${styles.bookAnother}`} prefetch={true}><Icon name="calendar" />Reservar outra aula</Link></> : <Empty icon="bike" title="Você ainda não tem aula marcada." href="/aluno/agenda" action="Reservar uma aula" primary>Toque no botão e escolha o dia, o horário e a sua bike.</Empty>}</section></div><section><div className={styles.sectionHeading}><h2>Suas últimas aulas</h2><Link href="/aluno/historico" prefetch={true}>Ver todas<Icon name="arrow" /></Link></div>{history.loading && !history.data ? <SkeletonScreen /> : history.error !== undefined ? <ErrorState error={history.error} retry={history.reload} /> : history.data?.items.length ? [...history.data.items].sort((a, b) => b.session.startsAt.localeCompare(a.session.startsAt)).map(item => <ReservationRow key={item.id} reservation={item} />) : <p className="muted">Suas aulas aparecem aqui depois que acontecerem.</p>}</section></>}</>;
}
function NextReservation({ reservation }: { reservation: Reservation }) {
  const session = reservation.session; const bike = { label: reservation.bikeLabel }; const deadline = session.cancelUntil;
  return <div className={styles.nextReservation}><Badge status={reservation.status} /><h2>{session.title}</h2><time className={styles.time} dateTime={session.startsAt}>{timeLabel(session.startsAt, session.timezone)}</time><p>{sessionDate(session)}<br />{session.instructor.name}{bike.label && <><br />Bike {bike.label}</>}</p>{deadline && Date.parse(deadline) > Date.now() && <p className="hint">Se não puder ir, cancele até {shortDateTime(deadline, session.timezone)}.</p>}<Link href={`/aluno/aulas/${reservation.sessionId}`} className="button secondary" prefetch={true}>Ver minha aula<Icon name="arrow" /></Link></div>;
}

export function Schedule({ admin = false }: { admin?: boolean }) {
  const { finance } = usePrivateApi(); // Only the owners create classes.
  const [day, setDay] = useState(''); const [mode, setMode] = useState<'day' | 'week'>('day'); const [instructor, setInstructor] = useState('');
  const [now, setNow] = useState(''); const [tools, setTools] = useState(false);
  // The agenda opens on the next class instead of an empty view: phones (day
  // mode) jump to the next day with a class; desktops (week mode) jump to the
  // week of the next class when the current week has none left (e.g. Sunday
  // night; students only, the admin week stays on "today"). Any date the person
  // picks cancels this one-time jump.
  const autoJump = useRef(false);
  useEffect(() => { setDay(studioToday()); setNow(new Date().toISOString()); const desktop = window.matchMedia('(min-width: 768px)').matches; if (desktop) setMode('week'); autoJump.current = !desktop || !admin; }, [admin]);
  // What is being typed in the date field, until it is a whole date (null = shows the chosen day).
  const [typed, setTyped] = useState<string | null>(null);
  const pick = (value: string) => { autoJump.current = false; setTyped(null); setDay(value); };
  const zone = STUDIO_TIMEZONE;
  const start = day ? weekStart(day) : ''; const range = start ? studioRange(start, 7) : null;
  useEffect(() => { setInstructor(''); }, [start]);
  const prefix = admin ? 'admin/' : '';
  const query = range ? `${prefix}sessions?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}` : null;
  const sessions = useResource<SessionDTO[]>(query, allPages);
  const plan = useResource<StudentBillingDTO>(!admin && sessions.data?.some(aboutPlan) ? 'me/billing' : null);
  const info = useResource<PublicInfoDTO>(!admin && sessions.data?.some(item => item.allowedActions.reasonCode === 'BOOKING_WINDOW') ? 'public/info' : null); // When the bookings open.
  // Next classes from now (default page size), for the jump and the empty-state shortcut.
  const upcoming = useResource<PageResult<SessionDTO>>(now ? `${prefix}sessions?from=${encodeURIComponent(now)}` : null);
  const bookable = (item: SessionDTO) => item.sessionStatus === 'published' || (admin && item.sessionStatus === 'draft');
  const nextClasses = (upcoming.data?.items ?? []).filter(bookable);
  const instructors = Array.from(new Map((sessions.data ?? []).map(item => [item.instructor.id, item.instructor.name]))).sort((a, b) => a[1].localeCompare(b[1]));
  useEffect(() => {
    if (!sessions.loading && sessions.error === undefined && instructor && !sessions.data?.some(item => item.instructor.id === instructor)) setInstructor('');
  }, [sessions.loading, sessions.error, sessions.data, instructor]);
  const visibleInstructor = instructors.some(([id]) => id === instructor) ? instructor : '';
  const filtered = (sessions.data ?? []).filter(item => (!visibleInstructor || item.instructor.id === visibleInstructor) && (mode === 'week' || dateInZone(item.startsAt, zone) === day));
  // Five classes a day: the ones that are over would push the next one off the screen, so one
  // button brings them back. For the student a class is over when it starts (it can no longer
  // be booked), unless it is their own. When nothing else is left, everything shows.
  const [showOver, setShowOver] = useState(false); useEffect(() => { setShowOver(false); }, [day, mode]);
  const isOver = (item: SessionDTO) => Date.parse(item.endsAt) <= Date.now() || (!admin && Date.parse(item.startsAt) <= Date.now() && item.myReservation?.status !== 'confirmed');
  // A class going on now keeps the agenda on it: at 19:05 the teacher wants tonight's class, not tomorrow's.
  const goingOn = filtered.some(item => bookable(item) && !isOver(item));
  useLayoutEffect(() => {
    if (!autoJump.current || !upcoming.data || !sessions.data || !day) return;
    autoJump.current = false; if (goingOn) return;
    const first = upcoming.data.items.find(item => item.sessionStatus === 'published' || (admin && item.sessionStatus === 'draft'));
    if (first) { const date = dateInZone(first.startsAt, zone); const lastVisible = mode === 'week' ? shiftDate(weekStart(day), 6) : day; if (date > lastVisible) setDay(date); }
  }, [upcoming.data, sessions.data, day, admin, mode, goingOn, zone]);
  const over = filtered.filter(isOver).length; const canHide = over > 0 && over < filtered.length;
  const groups = new Map<string, SessionDTO[]>();
  for (const item of canHide && !showOver ? filtered.filter(item => !isOver(item)) : filtered) { const key = dateInZone(item.startsAt, zone); groups.set(key, [...(groups.get(key) ?? []), item]); }
  const classDays = new Set((sessions.data ?? []).filter(bookable).map(item => dateInZone(item.startsAt, zone)));
  const lastShown = mode === 'week' && start ? shiftDate(start, 6) : day;
  const nextAfter = nextClasses.find(item => dateInZone(item.startsAt, zone) > lastShown);
  const jumpTo = (session: SessionDTO) => { pick(dateInZone(session.startsAt, zone)); setMode('day'); };
  return <><PageHeading title={admin ? 'Agenda do Studio' : 'Reservar uma aula'} description={admin ? 'Toque no dia e depois na aula para ver os alunos.' : 'Toque no dia. Depois, toque em “Reservar” no horário que você quer.'}>{admin && finance ? <Link href="/admin/aulas/nova" className="button">Criar aula</Link> : null}</PageHeading><div className={styles.dateArea}>{start && <div className={styles.weekNav} data-hidden={tools || undefined}><Button className="secondary" actorExempt aria-label="Semana anterior" onClick={() => pick(shiftDate(day, -7))}><Icon name="chevron-left" /></Button><strong>{dayMonth(studioNoon(start), zone)} a {dayMonth(studioNoon(shiftDate(start, 6)), zone)}</strong><Button className="secondary" actorExempt aria-label="Próxima semana" onClick={() => pick(shiftDate(day, 7))}><Icon name="chevron-right" /></Button></div>}{start && <Button className={`quiet ${styles.toolsToggle}`} actorExempt aria-expanded={tools} aria-controls="agenda-datas" onClick={() => setTools(!tools)}><Icon name="calendar" />{tools ? 'Fechar opções de data' : 'Escolher outra data'}</Button>}<div id="agenda-datas" className={styles.scheduleTools} data-open={tools || undefined}><div className={styles.dateNavigation}><Button className="secondary" actorExempt aria-label={mode === 'week' ? 'Semana anterior' : 'Dia anterior'} disabled={!day} onClick={() => pick(shiftDate(day, mode === 'week' ? -7 : -1))}><Icon name="chevron-left" /></Button><Field label="Escolha a data" type="date" required value={typed ?? day} onChange={event => { if (isStudioDay(event.target.value)) pick(event.target.value); else setTyped(event.target.value); }} onBlur={() => setTyped(null)} /><Button className="secondary" actorExempt aria-label={mode === 'week' ? 'Próxima semana' : 'Próximo dia'} disabled={!day} onClick={() => pick(shiftDate(day, mode === 'week' ? 7 : 1))}><Icon name="chevron-right" /></Button><Button className="quiet" actorExempt onClick={() => pick(studioToday())}>Hoje</Button></div><div className="actions" role="group" aria-label="Visualização da agenda"><Button actorExempt className={mode === 'day' ? '' : 'secondary'} aria-pressed={mode === 'day'} onClick={() => setMode('day')}>Dia</Button><Button actorExempt className={mode === 'week' ? '' : 'secondary'} aria-pressed={mode === 'week'} onClick={() => setMode('week')}>Semana</Button></div></div>{start && <div className={styles.week} aria-label="Dias da semana">{Array.from({ length: 7 }, (_, index) => shiftDate(start, index)).map(date => <button key={date} className={styles.day} aria-label={`${dateLabel(studioNoon(date), zone, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}${classDays.has(date) ? ', com aula' : ''}`} aria-pressed={date === day} onClick={() => { pick(date); setMode('day'); }}><span>{dateLabel(studioNoon(date), zone, { weekday: 'short', day: undefined, month: undefined })}</span><span>{date.slice(-2)}</span>{classDays.has(date) && <i className={styles.dayDot} aria-hidden="true" />}</button>)}</div>}{instructors.length > 1 && <div className={`field ${styles.instructorFilter}`} data-open={tools || undefined}><label htmlFor="instructor-filter">Professor nesta semana</label><select id="instructor-filter" value={visibleInstructor} onChange={event => setInstructor(event.target.value)}><option value="">Todos</option>{instructors.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></div>}</div>{sessions.loading && !sessions.data && <SkeletonScreen />}{sessions.error !== undefined ? <ErrorState error={sessions.error} retry={sessions.reload} /> : !sessions.loading && !filtered.length ? <Empty title={visibleInstructor ? 'Nenhuma aula com este filtro.' : mode === 'week' ? 'Nenhuma aula nesta semana.' : 'Nenhuma aula neste dia.'} action={nextAfter ? `Ver próxima aula: ${shortDateTime(nextAfter.startsAt, nextAfter.timezone)}` : undefined} onAction={nextAfter ? () => jumpTo(nextAfter) : undefined}>{nextAfter ? 'Os dias com aula têm um ponto no calendário acima.' : upcoming.data && upcoming.data.items.length < (upcoming.data.limit || 30) ? 'Ainda não há outras aulas marcadas na agenda.' : 'Escolha outro dia ou veja a semana completa.'}</Empty> : <>{canHide && <Button className={`quiet ${styles.overToggle}`} actorExempt aria-expanded={showOver} onClick={() => setShowOver(!showOver)}><Icon name="clock" />{showOver ? 'Esconder' : 'Mostrar'} {over === 1 ? `a aula que já ${admin ? 'terminou' : 'começou'}` : `as ${over} aulas que já ${admin ? 'terminaram' : 'começaram'}`}</Button>}{Array.from(groups).map(([date, items]) => <section key={date} aria-label={capitalizeFirst(dateLabel(studioNoon(date), zone, { weekday: 'long', year: 'numeric' }))}><h2 className={styles.dayHeading}>{capitalizeFirst(dateLabel(studioNoon(date), zone, { weekday: 'long', year: 'numeric' }))}</h2>{items.map(session => <SessionRow key={session.id} session={session} admin={admin} membership={plan.data?.membership} info={info.data} />)}</section>)}</>}</>;
}

function AddToCalendar({ session }: { session: SessionDTO }) {
  const event = { id: session.id, title: session.title, startsAt: session.startsAt, endsAt: session.endsAt, details: `Aula com ${session.instructor.name}.` };
  return <div className={styles.calendarLinks}><p className="hint">Quer guardar esta aula na agenda do seu celular?</p><div className="actions"><a className="button secondary" href={googleCalendarUrl(event)} target="_blank" rel="noopener noreferrer"><Icon name="calendar" />Google Agenda</a><button type="button" className="button secondary" onClick={() => downloadIcs(event)}><Icon name="calendar" />Outro calendário</button></div></div>;
}

export function SessionDetail({ id }: { id: string }) {
  const resource = useResource<SessionV2>(`sessions/${id}`); const operations = useOperations(); const session = resource.data;
  const bikes = useResource<BikeAvailability>(session?.bikeMode === 'required' || session?.myReservation?.bikeId ? `sessions/${id}/bikes` : null);
  const plan = useResource<StudentBillingDTO>(aboutPlan(session) ? 'me/billing' : null);
  const info = useResource<PublicInfoDTO>(session?.allowedActions.reasonCode === 'BOOKING_WINDOW' ? 'public/info' : null);
  const [selected, setSelected] = useState(''); const [confirmCancel, setConfirmCancel] = useState(false);
  const own = session?.myReservation; const intent = operations.intents.find(item => item.sessionId === id); const unresolved = !!intent; const busy = !!operations.busy;
  const selectedBike = bikes.data?.items.find(bike => bike.id === selected && bike.available);
  if (!session) return resource.error !== undefined ? <><Link className="back-link" href="/aluno/agenda">← Voltar aos horários</Link><ErrorState error={resource.error} retry={resource.reload} /></> : <Loading label="Carregando aula…" />;
  const calledOff = session.sessionStatus === 'cancelled'; // By the Studio: nothing left to choose here.
  const deadline = session.cancelUntil; const now = Date.now();
  const started = Date.parse(session.startsAt) <= now; const deadlinePassed = !!deadline && Date.parse(deadline) <= now;
  const bikesPending = session.bikeMode === 'required' && session.allowedActions.reserve && bikes.data === undefined && bikes.error === undefined;
  const ownBike = own?.bikeId ? bikeLabelOf(own, bikes.data?.items) : null;
  return <><Link className="back-link" href="/aluno/agenda">← Voltar aos horários</Link><PageHeading title={session.title} description={sessionSummary(session)} />{session.sessionStatus !== 'published' && <div className={`actions ${styles.detailStatus}`}><Badge status={session.sessionStatus} /></div>}<div className={styles.detailGrid}><section className={styles.sessionFacts}><dl className={styles.details}><div><dt>Data</dt><dd>{sessionDate(session)}</dd></div><div><dt>Horário</dt><dd><time dateTime={session.startsAt}>{timeLabel(session.startsAt, session.timezone)}</time> – <time dateTime={session.endsAt}>{timeLabel(session.endsAt, session.timezone)}</time> ({session.durationMinutes} min)</dd></div><div><dt>Professor</dt><dd>{session.instructor.name}</dd></div>{!calledOff && <div><dt>Vagas livres</dt><dd>{session.availability} de {session.capacity}</dd></div>}</dl>{resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}{own?.status !== 'confirmed' && !bikesPending && !calledOff && <><p className="hint">Vagas atualizadas às {timeLabel(session.asOf, session.timezone)}.</p><Button className="quiet" actorExempt onClick={resource.reload}><Icon name="refresh" />Atualizar vagas</Button></>}</section><section className={styles.bookingPanel} aria-label="Sua reserva">{calledOff ? <><h2>Aula cancelada</h2><p>{own ? 'O Studio cancelou esta aula e a sua reserva.' : 'O Studio cancelou esta aula.'}</p><Link className="button full" href="/aluno/agenda">Ver outros horários</Link></> : own?.status === 'confirmed' ? <><h2>Sua reserva está confirmada.</h2><p>Sua vaga está garantida.</p>{own.bikeId && <p className={styles.bikeLine}><Icon name="bike" />{ownBike ? <>Bike <strong>{ownBike}</strong></> : 'Carregando…'}</p>}{own.attendance !== 'unmarked' && <p>Presença: <Badge status={own.attendance} /></p>}{session.sessionStatus === 'published' && !started && <AddToCalendar session={session} />}<Link className="button full secondary" href="/aluno/reservas">Ver minhas aulas</Link>{session.sessionStatus === 'published' && !started && <><Button className="danger full" disabled={!operations.ready || busy || unresolved || deadlinePassed} onClick={() => setConfirmCancel(true)}>Cancelar reserva</Button>{deadline && <p className="hint">{deadlinePassed ? <CancelClosed session={session} /> : `Você pode cancelar até ${shortDateTime(deadline, session.timezone)}.`}</p>}<PushInvite /></>}</> : waitlistApplies(session) ? <WaitlistPanel session={session} onChange={resource.reload} /> : <><h2>Reserve sua aula</h2>{own?.status === 'cancelled' && <p className="hint">Sua reserva nesta aula foi cancelada.{session.allowedActions.reserve ? ' Se quiser, reserve de novo.' : ''}</p>}{session.bikeMode === 'required' && session.allowedActions.reserve && <><p>Toque na bike que você quer.</p>{bikesPending ? <Loading label="Carregando bikes…" /> : bikes.error !== undefined ? <ErrorState error={bikes.error} retry={bikes.reload} /> : bikes.data?.items.length ? <fieldset><legend className="sr-only">Bikes desta aula</legend>{(() => { const option = (bike: BikeAvailability['items'][number]) => <label key={bike.id} className={`${styles.bikeOption}${bike.unavailable ? ` ${styles.bikeUnavailable}` : ''}`}><input type="radio" name="bike" value={bike.id} checked={selected === bike.id} disabled={!bike.available || unresolved || busy} onChange={() => setSelected(bike.id)} /><span>{bike.label}<small>{bike.unavailable ? 'Indisponível' : bike.available ? 'Livre' : 'Ocupada'}</small></span></label>; const rows = bikeRows(bikes.data.items); return rows ? <div className={styles.bikeMap}><InstructorSpot />{rows.map((row, index) => <div className={styles.bikeRow} key={index}>{row.map(option)}</div>)}</div> : <div className={styles.bikeList}>{bikes.data.items.map(option)}</div>; })()}</fieldset> : <p>Nenhuma bike livre nesta aula.</p>}</>}{!session.allowedActions.reserve && <Notice tone="warning">{refusal(session, plan.data?.membership, info.data)}{session.allowedActions.reasonCode === 'PLAN_REQUIRED' && <p><Link href="/aluno/planos">Ver planos</Link></p>}{session.allowedActions.reasonCode === 'ABSENCE_PAUSE' && <p><Link href="/regras#falta-mensal">Ver a regra</Link></p>}</Notice>}{!bikesPending && <>{session.bikeMode === 'required' && session.allowedActions.reserve && <p className={styles.pickedBike} role="status">{selectedBike ? <>Você escolheu a <strong>bike {selectedBike.label}</strong>. Agora toque em “Confirmar reserva”.</> : 'Toque em uma bike livre. Depois, toque em “Confirmar reserva”.'}</p>}<Button className="full" disabled={!operations.ready || !session.allowedActions.reserve || !!resource.error || busy || unresolved || (session.bikeMode === 'required' && (!selectedBike || !!bikes.error || bikes.loading))} busy={busy && !unresolved} onClick={() => operations.run({ action: 'reserve', sessionId: id, ...(session.bikeMode === 'required' && selectedBike ? { bikeId: selectedBike.id } : {}) })}>Confirmar reserva</Button>{deadline && session.allowedActions.reserve && <p className="hint">{deadlinePassed ? 'O prazo para cancelar esta aula já passou. Depois de reservar, não dá para cancelar pelo app.' : `Se desistir, você pode cancelar até ${shortDateTime(deadline, session.timezone)}.`}</p>}</>}</>}{intent && operations.busy !== intent.key && <Notice tone="warning">{intent.action.endsWith('cancel') ? 'Não confirmamos se o cancelamento foi feito.' : 'Não confirmamos se sua reserva foi feita.'} Toque em “Verificar situação”, no topo da página.</Notice>}</section></div>{confirmCancel && own && <CancelDialog reservation={{ ...own, session }} onClose={() => setConfirmCancel(false)} />}</>;
}
/** Professor na frente da sala, centralizado diante da primeira fileira: mostra para que lado as bikes ficam viradas. */
export function InstructorSpot() {
  return <div className={styles.instructorSpot}>
    <svg viewBox="0 0 72 62" width="72" height="62" aria-hidden="true" focusable="false">
      <circle cx="36" cy="9" r="7" fill="currentColor" />
      <path d="M25 24q11-7 22 0l-3 17H28z" fill="currentColor" />
      <path d="M26 25 17 34l7 8M46 25l9 9-7 8" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      <path className={styles.instructorBike} d="M20 43h32M36 43v4M24 60h24" fill="none" strokeWidth="3" strokeLinecap="round" />
      <rect className={styles.instructorBike} x="32.5" y="47" width="7" height="12" rx="3.5" fill="none" strokeWidth="2.5" />
    </svg>
    <span>Professor<span className="sr-only">, na frente da primeira fileira</span></span>
  </div>;
}
export function CancelDialog({ reservation, onClose, admin = false, studentName }: { reservation: Reservation; onClose: () => void; admin?: boolean; studentName?: string }) {
  const operations = useOperations();
  return <Modal title="Cancelar esta reserva?" onClose={onClose} busy={!!operations.busy}><p>{studentName && <>{studentName}<br /></>}<strong>{reservation.session.title}</strong><br />{sessionDate(reservation.session)} às {timeLabel(reservation.session.startsAt, reservation.session.timezone)}</p><p>{admin ? 'A vaga e a bike ficam livres para outra pessoa. No pacote, a aula volta para o saldo do aluno.' : 'Sua vaga e a bike ficam livres para outra pessoa. No pacote, a aula volta para o seu saldo.'}</p><div className="actions"><Button className="danger" busy={!!operations.busy} onClick={async () => { await operations.run({ action: admin ? 'admin.cancel' : 'cancel', sessionId: reservation.sessionId, reservationId: reservation.id }); onClose(); }}>Sim, cancelar reserva</Button><Button className="secondary" disabled={!!operations.busy} onClick={onClose}>Não, manter reserva</Button></div></Modal>;
}
export function ReservationRow({ reservation, admin = false, studentName }: { reservation: Reservation; admin?: boolean; studentName?: string }) {
  const [cancel, setCancel] = useState(false); const operations = useOperations();
  const upcoming = reservation.status === 'confirmed' && Date.parse(reservation.session.startsAt) > Date.now();
  const bike = { label: upcoming || reservation.status === 'confirmed' ? reservation.bikeLabel : null };
  // Student: only before the class starts (like the class page). Admin: until it ends.
  const cancellable = reservation.status === 'confirmed' && reservation.session.sessionStatus === 'published'
    && (admin ? Date.parse(reservation.session.endsAt) > Date.now() : upcoming);
  const late = !admin && cancellable && !!reservation.session.cancelUntil && Date.parse(reservation.session.cancelUntil) <= Date.now();
  const twice = reservation.status === 'cancelled' && reservation.session.sessionStatus === 'cancelled'; // One label is enough.
  return <article className={styles.reservationRow}><div><div className="actions">{!twice && <Badge status={reservation.status} />}{reservation.session.sessionStatus !== 'published' && <Badge status={reservation.session.sessionStatus} />}</div>{admin && <p className="muted"><strong>{studentName ?? 'Carregando aluno…'}</strong></p>}<h2><Link href={`/${admin ? 'admin' : 'aluno'}/aulas/${reservation.sessionId}`} prefetch={true}>{reservation.session.title}</Link></h2><p>{sessionDate(reservation.session)} · {timeLabel(reservation.session.startsAt, reservation.session.timezone)}<br />{reservation.session.instructor.name}{bike.label && <> · Bike {bike.label}</>}</p>{reservation.attendance !== 'unmarked' && <p>Presença: <Badge status={reservation.attendance} /></p>}{late && <p className="hint"><CancelClosed session={reservation.session} /></p>}</div><div className="actions"><Link className="button secondary" href={`/${admin ? 'admin' : 'aluno'}/aulas/${reservation.sessionId}`} prefetch={true}>Ver aula</Link>{cancellable && !late && <Button className="quiet" disabled={!operations.ready || !!operations.busy || operations.intents.some(item => item.sessionId === reservation.sessionId)} onClick={() => setCancel(true)}>Cancelar reserva</Button>}</div>{cancel && <CancelDialog reservation={reservation} studentName={studentName} onClose={() => setCancel(false)} admin={admin} />}</article>;
}
export function Reservations({ history = false }: { history?: boolean }) {
  const [offset, setOffset] = useState(0); const [cancelledOnly, setCancelledOnly] = useState(false);
  const query = `me/reservations?history=${history}${history && cancelledOnly ? '&cancelledOnly=true' : ''}&limit=20&offset=${offset}`;
  const list = useResource<PageResult<Reservation>>(query);
  // By the date of the class: the next one first and, in the history, the latest one first (the server sorts by when it was booked).
  const items = [...(list.data?.items ?? [])].sort((a, b) => (history ? -1 : 1) * a.session.startsAt.localeCompare(b.session.startsAt));
  return <>
    <PageHeading title={history ? 'Seu histórico' : 'Minhas aulas'} description={history ? 'Aulas que já passaram e reservas canceladas.' : 'As aulas que você já reservou.'} />
    <nav className="tabs" aria-label="Período das reservas"><Link href="/aluno/reservas" prefetch={true} aria-current={!history ? 'page' : undefined}>Próximas</Link><Link href="/aluno/historico" prefetch={true} aria-current={history ? 'page' : undefined}>Histórico</Link></nav>
    {history && <label className="check-label"><input type="checkbox" checked={cancelledOnly} onChange={event => { setOffset(0); setCancelledOnly(event.target.checked); }} />Somente canceladas</label>}
    {list.loading && !list.data ? <SkeletonScreen /> : list.error !== undefined ? <ErrorState error={list.error} retry={list.reload} /> : list.data && !items.length ? <Empty icon="ticket" title={cancelledOnly ? 'Nenhuma reserva cancelada' : history ? 'Seu histórico ainda está em branco.' : 'Você ainda não tem aula marcada.'} href="/aluno/agenda" action="Reservar uma aula">{cancelledOnly ? 'Desmarque a caixinha acima para ver todas.' : history ? 'Suas aulas aparecem aqui depois que acontecerem.' : 'Toque no botão para escolher o dia e o horário.'}</Empty> : items.map(item => <ReservationRow key={item.id} reservation={item} />)}
    {list.data && list.error === undefined && (offset > 0 || list.data.items.length >= 20) && <Pager offset={offset} count={list.data.items.length} limit={20} onChange={setOffset} />}
  </>;
}
export function StudentProfile() {
  const privateApi = usePrivateApi();
  const resource = useResource<Profile>('me'); const [editing, setEditing] = useState(false); const [values, setValues] = useState({ fullName: '', phone: '' });
  const [baseVersion, setBaseVersion] = useState(0); const [busy, setBusy] = useState(false); const [error, setError] = useState<unknown>(); const [saved, setSaved] = useState(false); const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({}); const [logout, setLogout] = useState(false);
  const profile = resource.data;
  useUnsavedChanges(editing);
  if (!profile) return resource.error !== undefined ? <ErrorState error={resource.error} retry={resource.reload} /> : <Loading />;
  const begin = () => { setValues({ fullName: profile.fullName, phone: profile.phone ?? '' }); setBaseVersion(profile.version); setEditing(true); setSaved(false); setError(undefined); setFieldErrors({}); };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const parsed = profileUpdate.safeParse({ fullName: values.fullName, phone: values.phone.trim() || null });
    if (!parsed.success) { setFieldErrors(Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), 'Confira este campo e seu limite de caracteres.']))); focusInvalid(event.currentTarget); return; }
    setFieldErrors({}); setBusy(true); setError(undefined);
    try { await privateApi.request<Profile>('me', { method: 'PATCH', body: parsed.data, version: baseVersion }); setSaved(true); setEditing(false); revalidateStudio(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  async function signOut() { setBusy(true); setError(undefined); try { await unsubscribeThisDevice(); await api('auth/logout', { method: 'POST', body: {} }); clearIntents(); window.location.replace('/entrar'); } catch (error) { setError(error); setBusy(false); } }
  return <div className={styles.profile}><PageHeading title="Seu perfil" description="Seus dados de acesso e contato." />{resource.error !== undefined && <ErrorState error={resource.error} retry={resource.reload} />}{saved && <Notice tone="success">Perfil salvo.</Notice>}<dl className={styles.details}><div><dt>E-mail de acesso</dt><dd>{profile.email ?? 'Não informado'}</dd></div><div><dt>Conta</dt><dd>{profile.role === 'admin' ? 'Professor (administra o Studio)' : 'Aluno'}</dd></div></dl><p className="hint">Para trocar o e-mail de acesso, fale com o Studio.</p>{editing ? <form className="form-stack" onSubmit={save}><Field label="Nome completo" name="fullName" autoComplete="name" required maxLength={120} value={values.fullName} onChange={event => setValues({ ...values, fullName: event.target.value })} error={fieldErrors.fullName} /><Field label="Telefone (opcional)" name="phone" type="tel" autoComplete="tel" maxLength={32} value={values.phone} onChange={event => setValues({ ...values, phone: event.target.value })} error={fieldErrors.phone} />{error !== undefined && <ErrorState error={error} />}{error instanceof RequestError && error.code === 'VERSION_CONFLICT' && <div className="actions"><Button className="secondary" onClick={() => { setEditing(false); resource.reload(); }}>Desfazer e atualizar</Button></div>}<div className="actions"><Button type="submit" busy={busy}>Salvar alterações</Button><Button className="secondary" disabled={busy} onClick={() => setEditing(false)}>Não salvar</Button></div><p className="hint">Falta salvar. Toque em “Salvar alterações” antes de sair desta página.</p></form> : <><dl className={styles.details}><div><dt>Nome</dt><dd>{profile.fullName}</dd></div><div><dt>Telefone</dt><dd>{profile.phone || 'Não informado'}</dd></div></dl><div className="actions"><Button className="secondary" onClick={begin}>Editar perfil</Button></div></>}<NotificationSettings /><YourData email={profile.email} /><section className={styles.profileFoot} aria-labelledby="studio-contact-title"><h2 id="studio-contact-title">Fale com o Studio</h2><StudioContact variant="buttons" /></section><div className={styles.profileFoot}><h2>Senha e saída</h2><div className="actions"><Link href="/recuperar-senha" className="button secondary">Trocar minha senha</Link><Button className="quiet" onClick={() => setLogout(true)}><Icon name="logout" />Sair da conta</Button></div></div>{logout && <Modal title="Sair da sua conta?" onClose={() => setLogout(false)} busy={busy}><p>{editing ? 'Você mudou o perfil e ainda não salvou. Se sair agora, a mudança se perde.' : 'Tem certeza que quer sair? Para voltar, é só entrar de novo com seu e-mail e senha.'}</p>{error !== undefined && <ErrorState error={error} />}<div className="actions"><Button busy={busy} onClick={signOut}>Sair</Button><Button className="secondary" disabled={busy} onClick={() => setLogout(false)}>Continuar aqui</Button></div></Modal>}</div>;
}

function capitalizeFirst(text: string) { return text.charAt(0).toLocaleUpperCase('pt-BR') + text.slice(1); }
