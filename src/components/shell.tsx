'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AdminPaymentDTO, SessionIdentity, TermsDTO } from '@/contracts';
import { api } from '@/lib/ui/api';
import { unsubscribeThisDevice } from '@/lib/ui/push';
import { useResource } from '@/lib/ui/hooks';
import type { PageResult } from '@/lib/ui/types';
import { loginHref } from '@/lib/ui/navigation';
import { Brand, Button, ErrorState, Icon, Modal, type IconName } from './ui';
import { clearIntents, OperationsProvider } from './operations';
import styles from './studio.module.css';
import { PrivateActorProvider } from './private-actor';
import { TermsStrip } from './terms-strip';
import { StudentHelp } from './studio-contact';
import { PushGate } from './notification-settings';

const studentLinks: [string, string, IconName][] = [['/aluno', 'Início', 'home'], ['/aluno/agenda', 'Reservar', 'calendar'], ['/aluno/reservas', 'Minhas aulas', 'ticket'], ['/aluno/planos', 'Planos', 'card'], ['/aluno/perfil', 'Perfil', 'user']];
const adminBottomLinks: [string, string, IconName][] = [['/admin', 'Início', 'home'], ['/admin/agenda', 'Agenda', 'calendar'], ['/admin/reservas', 'Reservas', 'ticket'], ['/admin/presencas', 'Presenças', 'check']];
export const adminLinks = [['/admin', 'Início'], ['/admin/agenda', 'Agenda'], ['/admin/reservas', 'Reservas'], ['/admin/presencas', 'Presenças'], ['/admin/pagamentos', 'Pagamentos'], ['/admin/alunos', 'Alunos'], ['/admin/instrutores', 'Professores'], ['/admin/bicicletas', 'Bikes'], ['/admin/configuracoes', 'Políticas'], ['/admin/relatorios', 'Relatórios']];
// A teacher does not have these (the page and the server refuse them too).
const ownerLinks = new Set(['/admin/pagamentos', '/admin/instrutores', '/admin/configuracoes', '/admin/relatorios']);
const navGroups: Record<string, string> = { '/admin/agenda': 'Dia a dia', '/admin/alunos': 'Cadastros', '/admin/configuracoes': 'Studio' };
type ShellProps = { identity: SessionIdentity; admin?: boolean; terms?: TermsDTO | null; children: ReactNode };
export function StudioShell({ identity, admin = false, terms, children }: ShellProps) {
  return <PrivateActorProvider key={`${identity.userId}:${identity.role}`} identity={identity}><ShellContents identity={identity} admin={admin} terms={terms}>{children}</ShellContents></PrivateActorProvider>;
}
function ShellContents({ identity, admin = false, terms, children }: ShellProps) {
  const path = usePathname(); const previous = useRef(path); const [drawer, setDrawer] = useState(false); const [online, setOnline] = useState(true);
  const [logout, setLogout] = useState(false); const [loggingOut, setLoggingOut] = useState(false); const [error, setError] = useState<unknown>();
  const active = (href: string) => path === href || href === '/aluno/reservas' && path === '/aluno/historico' || href.endsWith('/agenda') && path.includes('/aulas/') || href === '/admin/alunos' && path.startsWith('/admin/alunos/');
  useEffect(() => {
    if (previous.current !== path) { document.getElementById('conteudo')?.focus(); previous.current = path; }
    const connectivity = () => setOnline(navigator.onLine); connectivity();
    const keyboard = () => { const viewport = window.visualViewport; document.documentElement.dataset.studioKeyboard = viewport && viewport.height < Math.min(500, window.innerHeight * .7) ? 'open' : 'closed'; }; keyboard();
    const expired = () => window.location.assign(loginHref(path));
    window.addEventListener('online', connectivity); window.addEventListener('offline', connectivity); window.addEventListener('studio:expired', expired); window.visualViewport?.addEventListener('resize', keyboard);
    return () => { window.removeEventListener('online', connectivity); window.removeEventListener('offline', connectivity); window.removeEventListener('studio:expired', expired); window.visualViewport?.removeEventListener('resize', keyboard); delete document.documentElement.dataset.studioKeyboard; };
  }, [identity.userId, identity.role, path]);
  async function signOut() { setLoggingOut(true); setError(undefined); try { await unsubscribeThisDevice(); await api('auth/logout', { method: 'POST', body: {} }); clearIntents(); window.location.replace('/entrar'); } catch (error) { setError(error); setLoggingOut(false); } }
  // One light read: pending Pix orders, shown as a badge on "Pagamentos"/"Mais".
  const pendingPayments = useResource<PageResult<AdminPaymentDTO>>(admin && identity.finance ? 'admin/payments?status=pending&limit=100' : null);
  const pending = pendingPayments.data?.items.length ?? 0;
  const pendingLabel = pending ? `${pending} Pix aguardando confirmação` : '';
  const navLinks = <>{adminLinks.filter(([href]) => identity.finance || !ownerLinks.has(href)).map(([href, label]) => <span key={href}>{navGroups[href] && <span className={styles.navGroup}>{navGroups[href]}</span>}<Link href={href} prefetch={true} aria-current={active(href) ? 'page' : undefined} onClick={() => setDrawer(false)}>{label}{href === '/admin/pagamentos' && pending > 0 && <span className={styles.navBadge}><span aria-hidden="true">{pending}</span><span className="sr-only">, {pendingLabel}</span></span>}</Link></span>)}</>;
  const content = <>{!online && <div className={styles.offline} role="status">Você está sem conexão. O que aparece aqui pode estar antigo. Conecte à internet para reservar.</div>}<main id="conteudo" tabIndex={-1} className={admin ? styles.adminMain : styles.studentMain}><OperationsProvider identity={identity}>{!admin && <TermsStrip terms={terms} />}{children}{!admin && path !== '/aluno/perfil' && <StudentHelp />}</OperationsProvider></main></>;
  const studentBottomNav = <nav className={styles.mobileBottomNav} aria-label="Navegação rápida do aluno">{studentLinks.map(([href, label, icon]) => { const isCurrent = active(href); return <Link key={href} href={href} prefetch={true} className={`${styles.tabItem}${isCurrent ? ` ${styles.activeTab}` : ''}`} aria-current={isCurrent ? 'page' : undefined}><div className={styles.tabIcon}><Icon name={icon} size={22} />{isCurrent && <span className={styles.activeDot} />}</div><span>{label}</span></Link>; })}</nav>;
  const adminBottomNav = <nav className={styles.mobileBottomNav} aria-label="Navegação rápida administrativa">{adminBottomLinks.map(([href, label, icon]) => { const isCurrent = active(href); return <Link key={href} href={href} prefetch={true} className={`${styles.tabItem}${isCurrent ? ` ${styles.activeTab}` : ''}`} aria-current={isCurrent ? 'page' : undefined}><div className={styles.tabIcon}><Icon name={icon} size={22} />{isCurrent && <span className={styles.activeDot} />}</div><span>{label}</span></Link>; })}<button type="button" className={styles.tabItem} onClick={() => setDrawer(true)} aria-label={`Mais opções administrativas${pending ? `, ${pendingLabel}` : ''}`}><div className={styles.tabIcon}><Icon name="menu" size={22} />{pending > 0 && <span className={styles.tabBadge} aria-hidden="true">{pending > 9 ? '9+' : pending}</span>}</div><span>Mais</span></button></nav>;
  return <>{admin ? <div className={styles.adminShell}><aside className={styles.sidebar}><Brand full href="/admin" /><nav aria-label="Administração" className={styles.adminNav}>{navLinks}</nav><div className={styles.sidebarFoot}>{identity.finance && <Link href="/aluno" className="button secondary"><Icon name="user" />Ver como aluno</Link>}<Button className="quiet" onClick={() => setLogout(true)}><Icon name="logout" />Sair</Button></div></aside><div className={styles.adminContent}><header className={styles.adminBar}><button className="icon-button" onClick={() => setDrawer(true)} aria-label="Abrir navegação administrativa"><Icon name="menu" /></button><span>Painel do Studio</span>{identity.finance && <Link href="/aluno">Ver como aluno</Link>}</header>{content}{adminBottomNav}</div></div> : <><header className={styles.appHeader}><div className={styles.appHeaderInner}><Brand href="/aluno" /><nav className={styles.desktopStudentNav} aria-label="Área do aluno">{studentLinks.map(([href, label, icon]) => <Link key={href} href={href} prefetch={true} aria-current={active(href) ? 'page' : undefined}><Icon name={icon} />{label}</Link>)}</nav>{identity.role === 'admin' && <Link href="/admin" className="button quiet">Painel</Link>}</div></header>{content}{studentBottomNav}{path !== '/aluno/perfil' && <PushGate />}</>}
    {drawer && <Modal title="Menu" drawer onClose={() => setDrawer(false)}><nav className={styles.drawerNav} aria-label="Administração mobile">{navLinks}</nav><Button className="quiet" onClick={() => { setDrawer(false); setLogout(true); }}><Icon name="logout" />Sair</Button></Modal>}
    {logout && <Modal title="Sair da sua conta?" onClose={() => setLogout(false)} busy={loggingOut}><p>Tem certeza que quer sair? Para voltar, é só entrar de novo com seu e-mail e senha.</p>{error !== undefined && <ErrorState error={error} />}<div className="actions"><Button busy={loggingOut} onClick={signOut}>Sair da conta</Button><Button className="secondary" disabled={loggingOut} onClick={() => setLogout(false)}>Continuar aqui</Button></div></Modal>}
  </>;
}
