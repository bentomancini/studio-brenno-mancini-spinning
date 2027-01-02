'use client';
import { useEffect, useRef, useState } from 'react';
import type { PendingAccountDTO } from '@/contracts';
import { shortDateTime, STUDIO_TIMEZONE } from '@/lib/ui/format';
import { revalidateStudio } from '@/lib/ui/hooks';
import { usePrivateApi } from './private-actor';
import { Button, ErrorState, Icon, Modal, Notice } from './ui';
import styles from './product.module.css';

const plain = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const nameOf = (account: PendingAccountDTO) => account.fullName ?? account.email;

/**
 * Who signed up and never opened the link of the e-mail. They are not students yet, so the list below does not
 * have them: a search by name has to find them here. Only for the owners.
 */
export function PendingAccounts({ accounts, error, reload, term }: { accounts?: PendingAccountDTO[]; error?: unknown; reload: () => void; term: string }) {
  const privateApi = usePrivateApi(); const [open, setOpen] = useState(false); const [chosen, setChosen] = useState<PendingAccountDTO | null>(null);
  const [confirmed, setConfirmed] = useState<string[]>([]); const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState(false); const [failure, setFailure] = useState<unknown>();
  // The button that was pressed leaves the window with its step: keep the keyboard and the screen reader inside.
  const step = useRef<HTMLDivElement>(null); const moved = useRef(false);
  useEffect(() => { if (moved.current) step.current?.focus(); moved.current = true; }, [chosen]);
  const search = plain(term); const found = (accounts ?? []).filter(account => !confirmed.includes(account.id) && (!search || plain(`${account.fullName ?? ''} ${account.email}`).includes(search)));
  async function confirm() {
    if (!chosen || busy) return; setBusy(true); setFailure(undefined);
    try {
      await privateApi.request(`admin/pending-accounts/${chosen.id}/confirm`, { method: 'POST', body: {} });
      setConfirmed(ids => [...ids, chosen.id]); setSuccess(`Conta de ${nameOf(chosen)} confirmada. Avise que já dá para entrar com o e-mail e a senha do cadastro.`); setChosen(null); revalidateStudio();
    } catch (error) { setFailure(error); } finally { setBusy(false); }
  }
  const close = () => { setOpen(false); setChosen(null); setSuccess(''); setFailure(undefined); };
  const people = `${found.length} ${found.length === 1 ? 'pessoa' : 'pessoas'}`;
  return <>
    {error !== undefined && !accounts && !term && <Notice tone="warning">Não deu para ver quem ainda não confirmou o e-mail. <button type="button" className="text-button" onClick={reload}>Tentar de novo</button></Notice>}
    {found.length > 0 && <button type="button" className={styles.attentionCard} onClick={() => setOpen(true)}><span className={styles.attentionIcon} aria-hidden="true"><Icon name="message" size={24} /></span><span><strong>{people} sem confirmar o <span style={{ whiteSpace: 'nowrap' }}>e-mail</span></strong><span>{term ? 'Com esse nome ou e-mail. Ainda não consegue entrar no app.' : 'Criaram a conta, mas ainda não conseguem entrar no app.'}</span></span><span className={styles.attentionCta}>Ver<Icon name="arrow" /></span></button>}
    {open && <Modal title={chosen ? `Confirmar a conta de ${nameOf(chosen)}?` : 'Sem confirmar o e-mail'} onClose={close} busy={busy}><div ref={step} tabIndex={-1} className={styles.pendingStep}>
      {chosen ? <>
        <p>E-mail do cadastro: <strong>{chosen.email}</strong></p>
        <p>Só confirme se a própria pessoa te disse que este e-mail é dela. Se estiver errado, peça para ela criar a conta de novo com o e-mail certo.</p>
        {chosen.admin && <Notice tone="warning"><strong>Atenção: este e-mail entra como administrador.</strong> Confirme só se tiver certeza de quem criou a conta.</Notice>}
        {failure !== undefined && <ErrorState error={failure} />}
        <div className="actions"><Button busy={busy} onClick={confirm}>Sim, confirmar</Button><Button className="secondary" disabled={busy} onClick={() => { setChosen(null); setFailure(undefined); }}>Voltar à lista</Button></div>
      </> : <>
        {success && <Notice tone="success">{success}</Notice>}
        {found.length ? <><p>Não abriram o link do e-mail. Se alguém chamar você, confira o e-mail com a pessoa e confirme por aqui.</p>
          <div className={styles.catalogRows}>{found.map(account => <article key={account.id} className={styles.catalogRow}><div><h3>{nameOf(account)}</h3>{account.fullName && <p>{account.email}</p>}<p>Cadastro em {shortDateTime(account.createdAt, STUDIO_TIMEZONE)}</p></div><div className="actions"><Button className="secondary" aria-label={`Confirmar conta de ${nameOf(account)}`} onClick={() => { setSuccess(''); setFailure(undefined); setChosen(account); }}>Confirmar conta</Button></div></article>)}</div></>
          : <p>{term ? 'Mais ninguém com esse nome ou e-mail.' : 'Mais ninguém esperando.'}</p>}
      </>}
    </div></Modal>}
  </>;
}
