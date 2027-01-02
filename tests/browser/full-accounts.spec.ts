// Accounts from beginning to end, through the real server, the real SQL and the links of the
// real e-mail templates: sign-up, forgotten password, invitation, long sessions and erasure.
import { test, expect } from '@playwright/test';
import { MOBILE, actorHeaders, evidencePath, json, noHorizontalOverflow, signedIn } from './qa-helpers';
import { control, freshBrowser, login, mailsTo, mailTo, newStudent, openMailLink, providers, signUp } from './full-helpers';

test.describe.configure({ mode: 'serial' }); test.use({ actionTimeout: 15000 });
const ana = { name: 'Ana Cadastro', email: 'ana-cadastro@example.invalid', password: 'primeira-senha' };

test('criar conta: confirma pelo e-mail, entra, sai e entra de novo', async ({ browser }) => {
  const phone = await freshBrowser(browser, MOBILE); const { page } = phone;
  try {
    await signUp(page, ana);
    // Tried to sign in before confirming: the app says what is missing.
    await login(page, ana.email, ana.password);
    await expect(page.getByText('Falta confirmar seu e-mail.')).toBeVisible();
    // A wrong password never reveals that the account exists.
    await login(page, ana.email, 'senha-errada'); await expect(page.getByText('E-mail ou senha errados.')).toBeVisible();

    const mail = await mailTo(ana.email, 'signup'); await openMailLink(page, mail);
    await expect(page).toHaveURL(/\/aluno$/); await expect(page.getByRole('heading', { name: 'Olá, Ana.' })).toBeVisible();
    // The terms were accepted in the form: nothing to accept again.
    await expect(page.getByText('Atualizamos as regras e a privacidade.')).toHaveCount(0);

    // The link works once only.
    const other = await freshBrowser(browser); await openMailLink(other.page, mail);
    await expect(other.page.getByRole('heading', { name: 'Não foi possível confirmar o acesso' })).toBeVisible(); await other.close();

    await page.goto('/aluno/perfil'); await page.getByRole('button', { name: 'Sair da conta' }).click(); await page.getByRole('button', { name: 'Sair', exact: true }).click();
    await expect(page).toHaveURL(/\/entrar$/); await page.goto('/aluno'); await expect(page).toHaveURL(/\/entrar/);
    await login(page, ana.email, ana.password); await expect(page).toHaveURL(/\/aluno$/);

    // Signing up again with the same e-mail does not say the account exists, and explains what to do.
    await freshBrowser(browser).then(async again => {
      await signUp(again.page, { ...ana, password: 'outra-senha' }); await expect(again.page.getByText('Não chegou nada?')).toBeVisible();
      expect(await mailsTo(ana.email, 'signup')).toHaveLength(1); await again.close();
    });
  } finally { expect(phone.issues).toEqual([]); await phone.close(); }
});

test('o e-mail não chegou: reenviar, aviso do Hotmail, e o dono confirma a conta pelo painel', async ({ browser }, info) => {
  test.setTimeout(120000);
  const admin = await signedIn(browser, 'admin', MOBILE); const phone = await freshBrowser(browser, MOBILE); const { page } = phone; const shot = (target: typeof page, name: string) => target.screenshot({ path: evidencePath(info, name) });
  const rita = { name: 'Rita Não Recebeu', email: 'rita-teste@hotmail.invalid', password: 'senha-da-rita' }; const caio = { name: 'Caio Também', email: 'caio-tambem@example.invalid', password: 'senha-do-caio' };
  try {
    await page.clock.install(); await signUp(page, rita); await expect(page.getByText('Você usa Hotmail ou Outlook?')).toBeVisible();
    // The provider would refuse a second e-mail within the minute, without saying so.
    await expect(page.getByRole('button', { name: /^Reenviar e-mail \(espere \d+ s\)$/ })).toBeDisabled(); expect(await noHorizontalOverflow(page)).toBe(true); await shot(page, 'confirmar-1-depois-do-cadastro.png');
    await page.clock.fastForward(61000); await page.getByRole('button', { name: 'Reenviar e-mail', exact: true }).click(); await expect(page.getByText('Pedido feito.')).toBeVisible(); await expect(page.getByRole('button', { name: /espere/ })).toBeDisabled();
    await mailTo(rita.email, 'signup', 2); expect(await page.getByRole('link', { name: 'Chame o Studio no WhatsApp' }).getAttribute('href')).toContain(encodeURIComponent(rita.email));
    // Another day, trying to sign in: the same help.
    await login(page, rita.email, rita.password); await expect(page.getByText('Falta confirmar seu e-mail.')).toBeVisible(); await expect(page.getByText('Lixo Eletrônico')).toBeVisible(); await shot(page, 'confirmar-2-ao-entrar.png');
    await page.getByRole('button', { name: 'Reenviar e-mail', exact: true }).click(); await mailTo(rita.email, 'signup', 3); expect(await noHorizontalOverflow(page)).toBe(true);
    await page.goto('/cadastro'); await signUp(page, caio); await expect(page.getByText('Você usa Hotmail ou Outlook?')).toHaveCount(0);

    // The owner looks for her by name, as she says it on WhatsApp: she is not a student yet, and is found all the same.
    const { page: panel } = admin; await panel.goto('/admin/alunos'); const card = panel.getByRole('button', { name: /sem confirmar o e-mail/ }); await expect(card).toContainText('2 pessoas'); await shot(panel, 'confirmar-3-painel.png');
    await panel.getByLabel('Buscar aluno pelo nome').fill('rita nao'); await expect(card).toContainText('1 pessoa'); await expect(panel.getByText('Nenhum cadastro encontrado.')).toBeVisible(); await card.click();
    const dialog = panel.getByRole('dialog'); await expect(dialog.getByText(rita.email)).toBeVisible(); await expect(dialog.getByText(caio.email)).toHaveCount(0); await shot(panel, 'confirmar-4-lista.png');
    await dialog.getByRole('button', { name: `Confirmar conta de ${rita.name}` }).click(); await expect(dialog.getByText('Só confirme se a própria pessoa')).toBeVisible(); await expect(dialog.getByText('entra como administrador')).toHaveCount(0); await shot(panel, 'confirmar-5-confirmar.png');
    await dialog.getByRole('button', { name: 'Voltar à lista' }).click(); await dialog.getByRole('button', { name: `Confirmar conta de ${rita.name}` }).click(); await dialog.getByRole('button', { name: 'Sim, confirmar' }).click();
    await expect(dialog.getByText(`Conta de ${rita.name} confirmada.`)).toBeVisible(); await dialog.getByRole('button', { name: 'Fechar' }).click(); await expect(card).toHaveCount(0);
    await panel.getByLabel('Buscar aluno pelo nome').fill(''); await expect(card).toContainText('1 pessoa'); expect(await noHorizontalOverflow(panel)).toBe(true);

    // She signs in with the password she had chosen, and from then on is a student like the others.
    await login(page, rita.email, rita.password); await expect(page).toHaveURL(/\/aluno$/); await expect(page.getByRole('heading', { name: 'Olá, Rita.' })).toBeVisible();
    await panel.getByLabel('Buscar aluno pelo nome').fill('Rita'); await expect(panel.getByRole('article').filter({ hasText: rita.name })).toContainText('Já usa o app');
  } finally { expect(admin.issues).toEqual([]); expect(phone.issues).toEqual([]); await admin.close(); await phone.close(); }
});

test('esqueci a senha: link por e-mail, senha nova, e os outros aparelhos saem', async ({ browser }) => {
  const old = await freshBrowser(browser); const phone = await freshBrowser(browser, MOBILE); const { page } = phone;
  try {
    await login(old.page, ana.email, ana.password); await expect(old.page).toHaveURL(/\/aluno$/);
    await page.goto('/entrar'); await page.getByRole('link', { name: 'Esqueci minha senha' }).click(); await expect(page.getByRole('heading', { name: 'Esqueceu a senha?' })).toBeVisible();
    await page.getByLabel('E-mail', { exact: true }).fill(ana.email); await page.getByRole('button', { name: 'Enviar link por e-mail' }).click();
    await expect(page.getByText('Se existir uma conta com este e-mail')).toBeVisible();
    const mail = await mailTo(ana.email, 'recovery'); await openMailLink(page, mail);
    await expect(page.getByRole('heading', { name: 'Crie uma senha nova' })).toBeVisible();
    await page.getByLabel('Nova senha', { exact: true }).fill('segunda-senha'); await page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('diferente');
    await page.getByRole('button', { name: 'Salvar nova senha' }).click(); await expect(page.getByText('As senhas precisam ser iguais.')).toBeVisible();
    await page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('segunda-senha'); await page.getByRole('button', { name: 'Salvar nova senha' }).click();
    await expect(page.getByText('Senha atualizada.')).toBeVisible();

    await old.page.goto('/aluno'); await expect(old.page).toHaveURL(/\/entrar/);
    await login(page, ana.email, ana.password); await expect(page.getByText('E-mail ou senha errados.')).toBeVisible();
    await login(page, ana.email, 'segunda-senha'); await expect(page).toHaveURL(/\/aluno$/);

    // An unknown address gets the same answer and no e-mail.
    await page.goto('/recuperar-senha'); await page.getByLabel('E-mail', { exact: true }).fill('ninguem@example.invalid'); await page.getByRole('button', { name: 'Enviar link por e-mail' }).click();
    await expect(page.getByText('Se existir uma conta com este e-mail')).toBeVisible(); expect(await mailsTo('ninguem@example.invalid')).toHaveLength(0);
  } finally { expect(old.issues).toEqual([]); expect(phone.issues).toEqual([]); await old.close(); await phone.close(); }
});

test('convite: o aluno cria a própria senha e entra com o cadastro que o Studio já tinha feito', async ({ browser }, info) => {
  test.setTimeout(90000);
  const admin = await signedIn(browser, 'admin'); const phone = await freshBrowser(browser, MOBILE); const email = 'bruno-convidado@example.invalid';
  try {
    const add = async (name: string, address: string) => {
      await admin.page.goto('/admin/alunos'); await admin.page.getByRole('button', { name: 'Adicionar aluno' }).click();
      await admin.page.getByLabel('Nome completo').fill(name); await admin.page.getByLabel('E-mail (opcional)').fill(address);
      await admin.page.getByRole('button', { name: 'Salvar cadastro' }).click(); await expect(admin.page.getByText('Cadastro salvo.')).toBeVisible();
      const row = admin.page.getByRole('article').filter({ hasText: name }); await row.getByRole('button', { name: 'Convidar para o app' }).click();
      await admin.page.getByRole('button', { name: 'Enviar convite' }).click(); return row;
    };
    const row = await add('Bruno Convidado', email);
    await expect(admin.page.getByText('Convite enviado por e-mail.')).toBeVisible(); await expect(row).toContainText('Convite enviado, falta confirmar');

    const { page } = phone; const mail = await mailTo(email, 'invite'); await page.goto(mail.link!); await page.screenshot({ path: evidencePath(info, 'convite-confirmar.png') }); await openMailLink(page, mail);
    await expect(page.getByRole('heading', { name: 'Crie sua senha' })).toBeVisible(); await page.screenshot({ path: evidencePath(info, 'convite-criar-senha.png') }); expect(await noHorizontalOverflow(page)).toBe(true);
    await page.getByLabel('Nova senha', { exact: true }).fill('senha-do-bruno'); await page.getByRole('textbox', { name: 'Confirme a nova senha' }).fill('senha-do-bruno');
    await page.getByRole('button', { name: 'Criar senha' }).click(); await expect(page.getByText('Senha criada.')).toBeVisible();
    await page.getByRole('link', { name: 'Ir para entrar' }).click();
    await login(page, email, 'senha-do-bruno'); await expect(page).toHaveURL(/\/aluno$/); await expect(page.getByRole('heading', { name: 'Olá, Bruno.' })).toBeVisible();

    await admin.page.reload(); await expect(row).toContainText('Já usa o app'); await expect(row).toHaveCount(1);
    // The address already has an account: the admin is told so, instead of "no internet".
    await add('Ana Repetida', ana.email); await expect(admin.page.getByText('Este e-mail já está ligado a outra conta.')).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(phone.issues).toEqual([]); await admin.close(); await phone.close(); }
});

test('sessão longa: depois de vencer a hora de acesso, o aluno continua dentro do app', async ({ browser }) => {
  await control('token-ttl', 3); const phone = await newStudent(browser, 'Lia Sessao', MOBILE); const { page } = phone;
  try {
    await control('token-ttl', 3600);
    await page.goto('/offline.html'); await page.waitForTimeout(4000); // The access token has really expired now (a page that asks nothing about the account).
    const before = (await providers()).refreshes;
    await page.goto('/aluno'); await expect(page.getByRole('heading', { name: 'Olá, Lia.' })).toBeVisible();
    expect((await providers()).refreshes).toBeGreaterThan(before);
    // The same with the screen already open: the next tap works.
    await control('token-ttl', 3); await page.goto('/recuperar-senha'); await phone.context.clearCookies(); await login(page, phone.email, phone.password); await expect(page).toHaveURL(/\/aluno$/);
    await control('token-ttl', 3600); await page.waitForTimeout(4000);
    await page.getByRole('link', { name: 'Planos', exact: true }).first().click(); await expect(page.getByRole('heading', { name: 'Planos', exact: true })).toBeVisible();
    await page.waitForTimeout(11000); // Past the 10 s in which the old refresh token is tolerated.
    await page.reload(); await expect(page.getByRole('heading', { name: 'Planos', exact: true })).toBeVisible();
  } finally { await control('token-ttl', 3600); expect(phone.issues).toEqual([]); await phone.close(); }
});

test('apagar os dados: o aluno some do cadastro e não entra mais', async ({ browser }) => {
  const admin = await signedIn(browser, 'admin'); const student = await newStudent(browser, 'Carla Apagada');
  try {
    await admin.page.goto('/admin'); const me = (await json(await admin.page.request.get('/api/v1/admin/students?q=Carla', { headers: await actorHeaders(admin.page) }))).data.items[0] as { id: string };
    await admin.page.goto(`/admin/alunos/${me.id}`); await admin.page.getByRole('button', { name: 'Apagar os dados' }).click();
    const confirm = admin.page.getByRole('button', { name: 'Sim, apagar os dados' }); await expect(confirm).toBeDisabled();
    await admin.page.getByLabel('Digite APAGAR para confirmar').fill('apagar'); await confirm.click();
    await expect(admin.page.getByText('Dados do aluno apagados.')).toBeVisible(); await expect(admin.page.getByRole('heading', { name: 'Aluno removido' })).toBeVisible();
    await expect(admin.page.locator('main')).not.toContainText(student.email);
    await student.page.goto('/aluno'); await expect(student.page).toHaveURL(/\/entrar/);
    await login(student.page, student.email, student.password); await expect(student.page.getByText('E-mail ou senha errados.')).toBeVisible();
  } finally { expect(admin.issues).toEqual([]); expect(student.issues).toEqual([]); await admin.close(); await student.close(); }
});
