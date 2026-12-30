'use client';
// Admin → Relatórios: month summary, plans expiring in 7 days and CSV export.
// A teacher gets only classes and students (the server sends nothing about money).
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { formatCents } from '@/lib/pix';
import { RequestError } from '@/lib/ui/api';
import { allPages, useResource } from '@/lib/ui/hooks';
import { DownloadError, downloadFile } from '@/lib/ui/download';
import { daysBetween, exportHref, methodLabels, monthLabel, monthOf, monthRange, shiftMonth } from '@/lib/ui/extras';
import { whatsappLink } from '@/lib/ui/studio-info';
import type { Student } from '@/lib/ui/types';
import { paymentMethods, type ClassReportDTO, type MonthReportDTO, type ReportExportKind } from '@/lib/ui/types-v2';
import { usePrivateApi } from './private-actor';
import { Button, ErrorState, Field, Icon, Loading, Notice, PageHeading } from './ui';
import styles from './v2.module.css';

const dayMonth = (value: string) => new Date(value).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
const unavailable = (error: unknown) => error instanceof RequestError && (error.status === 404 || error.status === 501 || error.status === 503);

export function AdminReports() {
  const { finance } = usePrivateApi();
  const [month, setMonth] = useState('');
  useEffect(() => { setMonth(monthOf()); }, []);
  const report = useResource<ClassReportDTO & Partial<MonthReportDTO>>(month ? `admin/reports/month?month=${month}` : null);
  const students = useResource<Student[]>(finance ? 'admin/students' : null, allPages);
  const data = report.data; const money = finance && data?.revenueCents !== undefined ? data as MonthReportDTO : null;
  return <>
    <PageHeading title="Relatórios" description={finance ? 'Como foi o mês: receita, alunos, aulas e ocupação.' : 'Como foi o mês: alunos, aulas e ocupação.'} />
    <div className={styles.monthPicker}>
      <Button actorExempt className="secondary" aria-label="Mês anterior" disabled={!month} onClick={() => setMonth(shiftMonth(month, -1))}><Icon name="chevron-left" /></Button>
      <Field label="Mês" type="month" value={month} onChange={event => { if (/^\d{4}-\d{2}$/.test(event.target.value)) setMonth(event.target.value); }} />
      <Button actorExempt className="secondary" aria-label="Próximo mês" disabled={!month} onClick={() => setMonth(shiftMonth(month, 1))}><Icon name="chevron-right" /></Button>
      <Button actorExempt className="quiet" onClick={() => setMonth(monthOf())}>Este mês</Button>
    </div>
    {!month || (report.loading && !data) ? <Loading label="Carregando relatório…" /> : report.error !== undefined && !data ? (unavailable(report.error) ? <Notice tone="warning">Os relatórios ainda não estão disponíveis.</Notice> : <ErrorState error={report.error} retry={report.reload} />) : data && <>
      <h2 className="sr-only">Resumo de {monthLabel(data.month)}</h2>
      <dl className={styles.cards}>
        {money && <><div className={styles.card}><dt>Receita</dt><dd>{formatCents(money.revenueCents)}<small>{money.paymentsCount} {money.paymentsCount === 1 ? 'pagamento' : 'pagamentos'}{money.courtesyCount ? ` · ${money.courtesyCount} ${money.courtesyCount === 1 ? 'cortesia' : 'cortesias'}` : ''}</small></dd></div>
        <div className={styles.card}><dt>Por forma de pagamento</dt><dd><ul className={styles.methodList}>{paymentMethods.filter(method => method === 'pix' || (method === 'courtesy' ? money.courtesyCount : (money.revenueByMethod[method] ?? 0) > 0)).map(method => <li key={method}><span>{methodLabels[method]}</span><strong>{formatCents(money.revenueByMethod[method] ?? 0)}</strong></li>)}</ul></dd></div></>}
        <div className={styles.card}><dt>Alunos ativos</dt><dd>{data.activeStudents}<small>{data.newStudents} {data.newStudents === 1 ? 'novo' : 'novos'} no mês</small></dd></div>
        <div className={styles.card}><dt>Aulas dadas</dt><dd>{data.classesHeld}<small>{data.reservationsConfirmed} {data.reservationsConfirmed === 1 ? 'reserva' : 'reservas'}</small></dd></div>
        <div className={styles.card}><dt>Ocupação média</dt><dd>{Math.round(data.occupancyPct)}%<small>das vagas das aulas do mês</small></dd></div>
        <div className={styles.card}><dt>Presenças</dt><dd>{data.attendancePresent}<small>{data.attendanceAbsent} {data.attendanceAbsent === 1 ? 'falta' : 'faltas'}</small></dd></div>
      </dl>
      {money && <section aria-labelledby="expiring-title">
        <h2 id="expiring-title">Planos vencendo em 7 dias</h2>
        {!money.expiringNext7Days.length ? <p className="muted">Nenhum plano vence nos próximos 7 dias.</p> :
          <table className={styles.table}><thead><tr><th>Aluno</th><th>Plano</th><th>Vence</th><th>Aulas</th><th><span className="sr-only">Ação</span></th></tr></thead><tbody>{money.expiringNext7Days.map(row => {
            const phone = students.data?.find(student => student.id === row.studentId)?.phone ?? null;
            const link = whatsappLink(phone, `Olá ${row.studentName.split(' ')[0]}! Seu plano ${row.planName} vence em ${dayMonth(row.expiresAt)}. Para não ficar sem aulas, é só renovar pelo app, na aba Planos.`);
            return <tr key={`${row.studentId}-${row.expiresAt}`}><td><Link href={`/admin/alunos/${row.studentId}`}>{row.studentName}</Link></td><td>{row.planName}</td><td>{dayMonth(row.expiresAt)}</td><td>{row.creditsLeft == null ? 'Ilimitado' : `${row.creditsLeft} ${row.creditsLeft === 1 ? 'restante' : 'restantes'}`}</td><td>{link ? <a className="button secondary" href={link} target="_blank" rel="noopener noreferrer"><Icon name="message" />WhatsApp</a> : <span className="muted">sem telefone</span>}</td></tr>;
          })}</tbody></table>}
      </section>}
    </>}
    {month && (data || report.error !== undefined) && <ExportBox month={month} finance={finance} />}
  </>;
}

function ExportBox({ month, finance }: { month: string; finance: boolean }) {
  const initial = monthRange(month);
  const [range, setRange] = useState(initial); const [busy, setBusy] = useState<ReportExportKind | null>(null); const [error, setError] = useState(''); const [done, setDone] = useState('');
  useEffect(() => { setRange(monthRange(month)); setError(''); setDone(''); }, [month]);
  const span = range.from && range.to ? daysBetween(range.from, range.to) : -1;
  const invalid = span < 0 ? 'A data final precisa ser igual ou depois da inicial.' : span > 365 ? 'Escolha até 366 dias.' : '';
  async function run(kind: ReportExportKind) {
    if (busy || invalid) return; setBusy(kind); setError(''); setDone('');
    try { const name = await downloadFile(exportHref(kind, range.from, range.to), `studio-${kind}-${range.from}-${range.to}.csv`); setDone(`Arquivo ${name} baixado. Abre no Excel ou no Google Planilhas.`); }
    catch (caught) { setError(caught instanceof DownloadError && [404, 501, 503].includes(caught.status) ? 'A exportação ainda não está disponível.' : 'Não foi possível exportar agora. Tente de novo em instantes.'); }
    finally { setBusy(null); }
  }
  return <section className={styles.exportBox} aria-labelledby="export-title">
    <h2 id="export-title" style={{ margin: 0 }}>Exportar planilha (CSV)</h2>
    <div className="form-grid"><Field label="De" type="date" value={range.from} onChange={event => setRange({ ...range, from: event.target.value })} /><Field label="Até" type="date" value={range.to} onChange={event => setRange({ ...range, to: event.target.value })} error={invalid || undefined} /></div>
    <div className="actions" style={{ marginTop: 0 }}>{finance && <Button actorExempt className="secondary" busy={busy === 'payments'} disabled={!!invalid || !!busy} onClick={() => run('payments')}><Icon name="card" />Exportar pagamentos</Button>}<Button actorExempt className="secondary" busy={busy === 'reservations'} disabled={!!invalid || !!busy} onClick={() => run('reservations')}><Icon name="ticket" />Exportar reservas</Button></div>
    {done && <Notice tone="success">{done}</Notice>}
    {error && <Notice tone="danger" alert>{error}</Notice>}
  </section>;
}
