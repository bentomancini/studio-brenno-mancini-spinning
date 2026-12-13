'use client';
// Public (no login) pieces: footer links and Regras/Privacidade content. The
// rules read their numbers from GET /api/v1/public/info and fall back to the
// production values if the info is unavailable.
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '@/lib/ui/api';
import { PRODUCTION_POLICIES, privacySections, studioRules, TERMS_VERSION } from '@/lib/ui/studio-rules';
import type { PublicInfoDTO } from '@/lib/ui/types-v2';
import { Brand } from './ui';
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
  return <footer className={studio.footer}><Brand inverse /><div className={studio.footerContact}><LegalLinks /><Link href="/entrar">Entrar</Link></div><p>Site desenvolvido por <a href="https://www.instagram.com/bento_mancini/" target="_blank" rel="noopener noreferrer">Bento Mancini</a></p></footer>;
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
