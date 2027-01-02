'use client';
import Link from 'next/link';
import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { credentials, signup, recovery, resetPassword, type SessionIdentity } from '@/contracts';
import { api, errorMessage, RequestError } from '@/lib/ui/api';
import { safeReturnTo } from '@/lib/ui/navigation';
import { TERMS_VERSION } from '@/lib/ui/types-v2';
import { JunkFolderHint, ResendEmail } from './resend-email';
import { Brand, Button, Field, focusInvalid, Notice, Password } from './ui';
import styles from './studio.module.css';
import v2 from './v2.module.css';

type AuthMode = 'login' | 'signup' | 'recovery' | 'reset';
const content = {
  login: { title: 'Entre na sua conta', description: 'Digite seu e-mail e sua senha.', button: 'Entrar', endpoint: 'login' },
  signup: { title: 'Crie sua conta', description: 'É rápido: nome, e-mail e uma senha.', button: 'Criar conta', endpoint: 'signup' },
  recovery: { title: 'Esqueceu a senha?', description: 'Digite seu e-mail. Vamos enviar um link para você criar uma senha nova.', button: 'Enviar link por e-mail', endpoint: 'recovery' },
  reset: { title: 'Crie uma senha nova', description: 'Escreva a senha nova duas vezes, igual nos dois campos.', button: 'Salvar nova senha', endpoint: 'reset-password' },
};
// An invited student creates the first password: same screen and proof, other words.
const invitedCopy = { ...content.reset, title: 'Crie sua senha', description: 'É a senha que você vai usar para entrar no app. Escreva duas vezes, igual nos dois campos.', button: 'Criar senha' };
const validationCopy: Record<string, string> = { email: 'Informe um e-mail válido.', fullName: 'Informe seu nome (até 120 caracteres).', password: 'A senha precisa ter pelo menos 6 letras ou números.', confirmation: 'As senhas precisam ser iguais.', acceptTerms: 'Para criar a conta, marque que você leu e aceita as regras e a privacidade.', termsVersion: 'Atualize a página e marque o aceite de novo.' };
export function AuthScreen({ mode, returnTo, result, invited = false }: { mode: AuthMode; returnTo?: string; result?: string; invited?: boolean }) {
  const [values, setValues] = useState({ email: '', fullName: '', password: '', confirmation: '' }); const [accepted, setAccepted] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({}); const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false); const [success, setSuccess] = useState(false); const [sentTo, setSentTo] = useState(''); const copy = invited ? invitedCopy : content[mode];
  const checkEmail = mode === 'signup' && success;
  // On a slow phone people type (or the phone fills in) before the page is ready: keep that text,
  // and light the button only when a tap on it works.
  const formRef = useRef<HTMLFormElement>(null); const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const typed = new FormData(formRef.current ?? undefined); const text = (name: string) => String(typed.get(name) ?? '');
    setValues({ email: text('email'), fullName: text('fullName'), password: text('password'), confirmation: text('confirmation') });
    setAccepted(typed.has('acceptTerms')); setReady(true);
  }, []);
  const set = (key: keyof typeof values) => (event: React.ChangeEvent<HTMLInputElement>) => { const { value } = event.target; setValues(current => ({ ...current, [key]: value })); setErrors(current => ({ ...current, [key]: '' })); };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (busy) return;
    const form = event.currentTarget; setError(undefined);
    const schema = mode === 'signup' ? signup : mode === 'login' ? credentials : mode === 'recovery' ? recovery : resetPassword;
    const input = mode === 'signup' ? { email: values.email, fullName: values.fullName, password: values.password } : mode === 'login' ? { email: values.email, password: values.password } : mode === 'recovery' ? { email: values.email } : { password: values.password };
    const parsed = schema.safeParse(input);
    const fieldErrors = parsed.success ? {} : Object.fromEntries(parsed.error.issues.map(issue => [String(issue.path[0]), mode === 'login' && issue.path[0] === 'password' ? 'Informe sua senha.' : validationCopy[String(issue.path[0])]]));
    if (mode === 'reset' && values.confirmation !== values.password) fieldErrors.confirmation = validationCopy.confirmation;
    if (mode === 'signup' && !accepted) fieldErrors.acceptTerms = validationCopy.acceptTerms;
    setErrors(fieldErrors); if (Object.keys(fieldErrors).length || !parsed.success) { focusInvalid(form); return; }
    setBusy(true);
    try {
      // Cadastro leva o aceite das Regras + Privacidade na versão atual.
      const payload = mode === 'signup' ? { ...parsed.data, acceptTerms: true, termsVersion: TERMS_VERSION } : parsed.data;
      const data = await api<SessionIdentity | { accepted: true }>(`auth/${copy.endpoint}`, { method: 'POST', body: payload });
      if (mode === 'login' && 'role' in data) { setValues({ email: '', fullName: '', password: '', confirmation: '' }); window.location.assign(safeReturnTo(returnTo, data.role)); return; }
      setSentTo('email' in parsed.data ? parsed.data.email : ''); setSuccess(true); setValues({ email: '', fullName: '', password: '', confirmation: '' }); setAccepted(false);
    } catch (error) {
      setError(error); if (error instanceof RequestError && error.code === 'EMAIL_NOT_CONFIRMED') setSentTo('email' in parsed.data ? parsed.data.email : '');
      if (error instanceof RequestError && error.fieldErrors) { setErrors(Object.fromEntries(Object.keys(error.fieldErrors).map(field => [field, validationCopy[field] ?? 'Confira este campo.']))); focusInvalid(form); }
      else requestAnimationFrame(() => document.getElementById('auth-feedback')?.focus());
    } finally { setBusy(false); }
  }
  return <><header className={styles.publicHeader}><Brand /><nav aria-label="Navegação de acesso" className={styles.publicNav}><Link href="/">Voltar ao início</Link></nav></header><main id="conteudo" tabIndex={-1} className={styles.authMain}><aside className={styles.authIntro}><h2>Seu ritmo.<br />Sua próxima aula.</h2><p>A agenda e as reservas do Studio, no seu tempo.</p><div className={styles.cadence} aria-hidden="true" /></aside><section className={styles.authForm}><h1>{checkEmail ? 'Confira seu e-mail' : copy.title}</h1>{checkEmail ? <><p>Enviamos um link para <strong>{sentTo || 'o seu e-mail'}</strong>. Abra o e-mail (veja também as pastas Spam e Promoções) e toque em “Confirmar”. Depois é só entrar com seu e-mail e senha.</p><JunkFolderHint email={sentTo} /><p className="hint">Não chegou nada? Talvez você já tenha uma conta. Toque em “Ir para entrar” e depois em “Esqueci minha senha”.</p></> : <p>{copy.description}</p>}{result === 'invalid_link' && <Notice tone="warning">Este link não vale mais. Peça um link novo em “Esqueci minha senha” ou entre com sua senha.</Notice>}{result === 'unavailable' && <Notice tone="warning">Não conseguimos abrir o link agora. Peça um link novo e tente de novo em alguns minutos.</Notice>}{success ? <div className="form-stack">{mode !== 'signup' && <Notice tone="success">{mode === 'recovery' ? 'Se existir uma conta com este e-mail, enviamos um link para criar uma nova senha. Abra o link neste mesmo aparelho e veja também as pastas Spam e Promoções. Se não chegar em alguns minutos, peça de novo.' : invited ? 'Senha criada. Agora entre com seu e-mail e esta senha.' : 'Senha atualizada. Entre novamente com sua nova senha.'}</Notice>}{mode === 'recovery' && <JunkFolderHint email={sentTo} />}<Link href="/entrar" className="button">Ir para entrar</Link>{checkEmail && sentTo && <ResendEmail email={sentTo} justSent />}{mode !== 'reset' && <Button className="quiet" onClick={() => setSuccess(false)}>{mode === 'signup' ? 'Usar outro e-mail' : 'Voltar ao formulário'}</Button>}</div> : <form ref={formRef} className="form-stack" onSubmit={submit}>
      {mode === 'signup' && <Field label="Nome completo" name="fullName" autoComplete="name" required maxLength={120} value={values.fullName} onChange={set('fullName')} error={errors.fullName} />}
      {mode !== 'reset' && <Field label="E-mail" name="email" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} required maxLength={254} value={values.email} onChange={set('email')} error={errors.email} />}
      {mode !== 'recovery' && <Password label={mode === 'reset' ? 'Nova senha' : 'Senha'} name="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'login' ? 1 : 6} maxLength={128} value={values.password} onChange={set('password')} error={errors.password} hint={mode !== 'login' ? 'Pelo menos 6 letras ou números. Toque em “Mostrar” para conferir.' : undefined} />}
      {mode === 'reset' && <Password label="Confirme a nova senha" name="confirmation" autoComplete="new-password" required minLength={6} maxLength={128} value={values.confirmation} onChange={set('confirmation')} error={errors.confirmation} />}
      {mode === 'signup' && <div className="field"><label className={v2.termsCheck} data-invalid={!!errors.acceptTerms || undefined}><input type="checkbox" name="acceptTerms" checked={accepted} onChange={event => { setAccepted(event.target.checked); setErrors({ ...errors, acceptTerms: '' }); }} aria-invalid={!!errors.acceptTerms || undefined} aria-describedby={errors.acceptTerms ? 'accept-terms-error' : undefined} /><span>Li e aceito as <Link href="/regras" target="_blank">Regras do Studio</Link> e a <Link href="/privacidade" target="_blank">Política de Privacidade</Link>.</span></label>{errors.acceptTerms && <p id="accept-terms-error" className="field-error">{errors.acceptTerms}</p>}</div>}
      {mode === 'login' && <Link href="/recuperar-senha">Esqueci minha senha</Link>}
      {error !== undefined && <div id="auth-feedback" tabIndex={-1}><Notice tone="danger" alert>{errorMessage(error)}{error instanceof RequestError && ['RECOVERY_INVALID', 'PASSWORD_UPDATE_FAILED_RESTART_RECOVERY'].includes(error.code) && <p><Link href="/recuperar-senha">Pedir um link novo</Link></p>}</Notice></div>}
      {error instanceof RequestError && error.code === 'EMAIL_NOT_CONFIRMED' && sentTo && <><JunkFolderHint email={sentTo} /><ResendEmail key={sentTo} email={sentTo} /></>}
      <Button type="submit" busy={busy} disabled={!ready} className="full">{copy.button}</Button>{mode === 'signup' && <p className="hint">Depois de criar a conta, vamos enviar um link de confirmação para o seu e-mail.</p>}
    </form>}<div className={styles.authLinks}>{mode === 'login' ? <><span>Ainda não tem conta?</span><Link href={`/cadastro${returnTo ? `?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}` : ''}`} className="button secondary">Criar conta</Link></> : <Link href={`/entrar${returnTo ? `?returnTo=${encodeURIComponent(safeReturnTo(returnTo))}` : ''}`}>Já tenho conta</Link>}</div></section></main></>;
}
