'use client';
// Public (no login) pieces: footer links, Regras/Privacidade content and the
// home sections fed by GET /api/v1/public/info. Every block degrades quietly:
// if the info is unavailable the rules use the production values and the home
// sections simply stay hidden.
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/ui/api';
import { formatCents } from '@/lib/pix';
import { shortDay, timeLabel } from '@/lib/ui/format';
import { PRODUCTION_POLICIES, privacySections, studioRules, TERMS_VERSION } from '@/lib/ui/studio-rules';
import type { PublicInfoDTO } from '@/lib/ui/types-v2';
import { Brand, Icon } from './ui';
import { StudioContact } from './studio-contact';
import studio from './studio.module.css';
import styles from './v2.module.css';

// One request per page view, shared by every block that needs it.
let pending: Promise<PublicInfoDTO | null> | null = null;
function loadPublicInfo() {
  pending ??= api<PublicInfoDTO>('public/info').catch(() => { pending = null; return null; });
  return pending;
}
export function usePublicInfo() {
  const [state, setState] = useState<{ info: PublicInfoDTO | null; done: boolean }>({ info: null, done: false });
  useEffect(() => { let alive = true; loadPublicInfo().then(info => { if (alive) setState({ info, done: true }); }); return () => { alive = false; }; }, []);
  return state;
}

export const versionLabel = (version = TERMS_VERSION) => version.split('-').reverse().join('/');

export function LegalLinks({ className }: { className?: string }) {
  return <span className={`${styles.legalLinks} ${className ?? ''}`}><Link href="/regras">Regras do Studio</Link><Link href="/privacidade">Privacidade</Link></span>;
}

export function PublicFooter() {
  return <footer className={studio.footer}><Brand inverse /><div className={studio.footerContact}><StudioContact /><LegalLinks /><Link href="/entrar">Entrar</Link></div><p>Site desenvolvido por <a href="https://www.instagram.com/bento_mancini/" target="_blank" rel="noopener noreferrer">Bento Mancini</a></p></footer>;
}

export function PublicPage({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return <div className={studio.landing}>
    <header className={studio.publicHeader}><Brand inverse /><nav aria-label="Navegação principal" className={studio.publicNav}><Link href="/entrar">Entrar</Link><Link href="/cadastro" className="button secondary">Criar conta</Link></nav></header>
    <main id="conteudo" tabIndex={-1} className={styles.legalMain}>
      <header className={styles.legalHead}><h1>{title}</h1><p>{description}</p><p className={styles.legalVersion}>Versão de {versionLabel()}</p></header>
      {children}
    </main>
    <PublicFooter />
  </div>;
}

export function RulesContent() {
  const { info } = usePublicInfo();
  const rules = studioRules(info?.policies ?? PRODUCTION_POLICIES);
  return <>
    <ol className={styles.ruleList}>{rules.map(rule => <li key={rule.id} id={rule.id}><h2>{rule.title}</h2><p>{rule.text}</p></li>)}</ol>
    <section className={styles.legalSection} aria-labelledby="regras-contato"><h2 id="regras-contato">Dúvidas</h2><p>Fale com o Studio:</p><StudioContact variant="buttons" /><p className="hint">Veja também a <Link href="/privacidade">Política de Privacidade</Link>.</p></section>
  </>;
}

export function PrivacyContent() {
  return <>
    {privacySections().map(section => <section key={section.id} id={section.id} className={styles.legalSection} aria-labelledby={`privacidade-${section.id}`}>
      <h2 id={`privacidade-${section.id}`}>{section.title}</h2>
      {section.paragraphs.map(text => <p key={text}>{text}</p>)}
      {section.items && <ul>{section.items.map(item => <li key={item}>{item}</li>)}</ul>}
    </section>)}
    <section className={styles.legalSection} aria-labelledby="privacidade-contato"><h2 id="privacidade-contato">Contato</h2><StudioContact variant="buttons" /><p className="hint">Veja também as <Link href="/regras">Regras do Studio</Link>.</p></section>
  </>;
}

const durationLabel = (days: number) => days % 30 === 0 ? `${days / 30} ${days === 30 ? 'mês' : 'meses'}` : `${days} ${days === 1 ? 'dia' : 'dias'}`;
// Home: "Planos e preços" + "Próximas aulas". Hidden until (and unless) the info arrives.
export function LandingExtras() {
  const { info } = usePublicInfo();
  if (!info) return null;
  const plans = info.plans; const classes = info.nextClasses.slice(0, 6);
  if (!plans.length && !classes.length) return null;
  return <section className={styles.landingExtras} aria-label="Planos e próximas aulas"><div className={styles.landingExtrasInner}>
    {classes.length > 0 && <section aria-labelledby="proximas-aulas"><h2 id="proximas-aulas">Próximas aulas</h2>
      <ul className={styles.publicClasses}>{classes.map(item => <li key={`${item.startsAt}-${item.title}`}>
        <time dateTime={item.startsAt}><strong>{shortDay(item.startsAt, item.timezone)}</strong><span>{timeLabel(item.startsAt, item.timezone)}</span></time>
        <div><h3>{item.title}</h3><p>{item.instructorName}</p></div>
        <span className={`badge ${item.available > 0 ? 'positive' : 'warning'}`}>{item.available > 0 ? `${item.available} de ${item.capacity} ${item.capacity === 1 ? 'vaga' : 'vagas'}` : 'Lotada'}</span>
      </li>)}</ul>
      <Link href="/entrar?returnTo=%2Faluno%2Fagenda" className="button secondary">Reservar minha bike<Icon name="arrow" /></Link>
    </section>}
    {plans.length > 0 && <section aria-labelledby="planos-precos"><h2 id="planos-precos">Planos e preços</h2>
      <ul className={styles.publicPlans}>{plans.map(plan => { const promo = plan.promoPriceCents != null && plan.promoPriceCents < plan.priceCents; const price = promo ? plan.promoPriceCents! : plan.priceCents; return <li key={plan.id}>
        <h3>{plan.name}</h3>
        <p className={styles.publicPrice}>{promo && <s>{formatCents(plan.priceCents)}</s>}<strong>{formatCents(price)}</strong></p>
        <p className="muted">{plan.kind === 'credits' && plan.classCredits ? `${plan.classCredits} ${plan.classCredits === 1 ? 'aula' : 'aulas'} · validade de ${plan.durationDays} dias · ${formatCents(Math.round(price / plan.classCredits))} por aula` : `Aulas ilimitadas por ${durationLabel(plan.durationDays)}`}</p>
        {plan.description && <p className="muted">{plan.description}</p>}
      </li>; })}</ul>
      <p className="hint">Pagamento por Pix, direto pelo app. <Link href="/regras">Veja as regras do Studio</Link>.</p>
      <Link href="/cadastro" className="button">Criar conta<Icon name="arrow" /></Link>
    </section>}
  </div></section>;
}
