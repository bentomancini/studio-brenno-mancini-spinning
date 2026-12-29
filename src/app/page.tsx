import Link from 'next/link';
import type { Metadata } from 'next';
import { Brand, Icon } from '@/components/ui';
import { PublicFooter } from '@/components/public-site';
import styles from '@/components/studio.module.css';

const url = 'https://studio-brenno-mancini-spinning.vercel.app/';
const name = 'Sprint Club Holambra';
export const metadata: Metadata = {
  alternates: { canonical: url },
  openGraph: { siteName: name, title: name, description: 'Consulte a agenda e gerencie suas reservas de spinning no Sprint Club Holambra.', url, type: 'website', locale: 'pt_BR' },
  robots: { index: true, follow: true },
};

// The name Google shows above the result; without it, it showed "Vercel".
const site = JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebSite', name, alternateName: 'Sprint Club', url });

export default function Landing() {
  return <div className={styles.landing}><script type="application/ld+json" dangerouslySetInnerHTML={{ __html: site }} /><header className={styles.publicHeader}><Brand /><nav aria-label="Navegação principal" className={styles.publicNav}><Link href="/entrar">Entrar</Link><Link href="/cadastro" className="button secondary">Criar conta</Link></nav></header><main id="conteudo" tabIndex={-1}><section className={styles.hero}><h1>Encontre<br />seu <span>ritmo.</span></h1><p>Spinning no Sprint Club Holambra. Reserve sua aula e sua bike pelo celular.</p><Link href="/entrar?returnTo=%2Faluno%2Fagenda" className="button">Reservar uma aula<Icon name="arrow" /></Link><div className={styles.cadence} aria-hidden="true" /></section><section className={styles.landingInfo}><div className={styles.landingInfoInner}><div><h2>Como funciona</h2><p className="muted">Três passos, tudo pelo celular.</p><Link href="/cadastro">Criar conta<Icon name="arrow" /></Link></div><ol className={styles.steps}><li><div><h3>Crie sua conta</h3><p>Use seu nome, e-mail e uma senha. Depois, confirme no e-mail que você receber.</p></div></li><li><div><h3>Escolha seu plano</h3><p>Pague com Pix pelo aplicativo do seu banco.</p></div></li><li><div><h3>Reserve sua aula</h3><p>Toque no dia, no horário e na sua bike. Veja também as <Link href="/regras">regras do Studio</Link>.</p></div></li></ol></div></section></main><PublicFooter /></div>;
}
