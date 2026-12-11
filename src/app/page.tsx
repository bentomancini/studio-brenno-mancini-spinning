import Link from 'next/link';
import type { Metadata } from 'next';
import { Brand, Icon } from '@/components/ui';
import { StudioContact } from '@/components/studio-contact';
import styles from '@/components/studio.module.css';

export const metadata: Metadata = {
  alternates: { canonical: 'https://studio-brenno-mancini-spinning.vercel.app/' },
  robots: { index: true, follow: true },
};

export default function Landing() {
  return <div className={styles.landing}><header className={styles.publicHeader}><Brand inverse /><nav aria-label="Navegação principal" className={styles.publicNav}><Link href="/entrar">Entrar</Link><Link href="/cadastro" className="button secondary">Criar conta</Link></nav></header><main id="conteudo" tabIndex={-1}><section className={styles.hero}><h1>Encontre<br />seu <span>ritmo.</span></h1><p>Spinning no Studio Brenno Mancini. Sua próxima aula começa na agenda.</p><Link href="/entrar?returnTo=%2Faluno%2Fagenda" className="button">Ver agenda<Icon name="arrow" /></Link><div className={styles.cadence} aria-hidden="true" /></section><section className={styles.landingInfo}><div className={styles.landingInfoInner}><div><h2>Da escolha da aula à sua bicicleta.</h2><p className="muted">Acesse a programação, consulte as vagas e acompanhe suas reservas em um só lugar.</p><Link href="/cadastro">Criar conta<Icon name="arrow" /></Link></div><ol className={styles.steps}><li><div><h3>Entre na agenda</h3><p>Entre com seu e-mail e senha para ver os horários e os instrutores de cada aula.</p></div></li><li><div><h3>Escolha sua aula</h3><p>Confira os detalhes e selecione uma bicicleta quando a aula permitir.</p></div></li><li><div><h3>Acompanhe sua reserva</h3><p>Veja a confirmação e gerencie seus próximos encontros, conforme as regras do Studio.</p></div></li></ol></div></section></main><footer className={styles.footer}><Brand inverse /><div className={styles.footerContact}><StudioContact /><Link href="/entrar">Entrar</Link></div><p>Site desenvolvido por <a href="https://www.instagram.com/bento_mancini/" target="_blank" rel="noopener noreferrer">Bento Mancini</a></p></footer></div>;
}
