import type { ReactNode } from 'react';
import Link from 'next/link';
import { unstable_rethrow } from 'next/navigation';
import { pageIdentity, pageTerms } from '@/lib/server/page-auth';
import { ApiError } from '@/lib/server/errors';
import { StudioShell } from './shell';
import { Brand } from './ui';
import styles from './studio.module.css';

export async function ProtectedScreen({ path, admin = false, finance = false, children }: { path: string; admin?: boolean; /** Only for the owners: payments, Studio rules, reports, teachers and creating classes. */ finance?: boolean; children: ReactNode }) {
  let identity; const terms = admin ? null : pageTerms(); // In parallel with the session check; never rejects.
  try { identity = await pageIdentity(admin, path); }
  catch (error) {
    unstable_rethrow(error);
    const forbidden = error instanceof ApiError && error.status === 403;
    return <main id="conteudo" tabIndex={-1} className={styles.statusPage}><Brand full /><h1>{forbidden ? 'Acesso não permitido' : 'O Studio está indisponível no momento'}</h1><p>{forbidden ? 'Esta área exige uma conta administrativa ativa. O conteúdo protegido não foi carregado.' : 'Não foi possível consultar sua sessão com segurança. Nenhuma reserva foi enviada. Tente novamente em instantes.'}</p><div className="actions"><a className="button" href={path}>Tentar novamente</a><Link className="button secondary" href={forbidden ? '/aluno' : '/entrar'}>{forbidden ? 'Área do aluno' : 'Ir para entrar'}</Link><Link href="/">Início do site</Link></div></main>;
  }
  if (finance && !identity.finance) return <main id="conteudo" tabIndex={-1} className={styles.statusPage}><Brand full /><h1>Acesso não permitido</h1><p>Esta parte fica só com os responsáveis pelo Studio.</p><div className="actions"><Link className="button" href="/admin">Voltar ao painel</Link></div></main>;
  return <StudioShell identity={identity} admin={admin} terms={await terms}>{children}</StudioShell>;
}
