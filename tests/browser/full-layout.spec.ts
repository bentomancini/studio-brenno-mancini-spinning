// Walks through every screen, and every window or panel a button opens, on phones and iPads
// (upright and lying down) with long names and real data, and measures the layout.
import { writeFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { evidencePath } from './qa-helpers';
import { freshBrowser } from './full-helpers';
import { prepare, readOnly, walk, type Actor } from './layout-walk';

const PHONE = { width: 390, height: 844 };
test('celular e iPad: nada colado, cortado, sobreposto nem fora da tela', async ({ browser }, info) => {
  test.setTimeout(45 * 60000); const report = new Map<string, string[]>();
  const { admin, student, buyer, fresh, running, open, mine, full, students } = await prepare(browser);
  const guest = await freshBrowser(browser, PHONE);
  try {
    for (const actor of [admin, student, buyer, fresh, guest]) await readOnly(actor.page);
    // A payment to check, with the longest text.
    await admin.page.route('**/api/v1/admin/payments/reviews', route => route.fulfill({ json: { data: { items: ['paid_twice', 'needs_review'].map((outcome, i) => ({ id: `evt_${i}`, outcome, event: 'PAYMENT_REFUNDED', paidCents: 69990, paymentStatus: 'paid', amountCents: 69990, studentId: students[0], studentName: 'Maria Aparecida dos Santos Albuquerque de Oliveira', planName: 'Pacote de 20 aulas para usar quando quiser', reference: 'SBMTESTE', receivedAt: new Date().toISOString() })) } } }));
    const only = process.env.LAYOUT_ONLY?.split(','); const visit = async (actor: Actor, who: string, screens: [string, string][]) => { for (const [path, name] of screens) if (!only || only.some(part => `${who} ${name}`.includes(part))) await walk(actor, who, path, name, report, info); };
    await visit(guest, 'visitante', [['/', 'início'], ['/entrar', 'entrar'], ['/cadastro', 'cadastro'], ['/recuperar-senha', 'recuperar senha'], ['/redefinir-senha', 'nova senha'], ['/privacidade', 'privacidade'], ['/regras', 'regras'], ['/nao-existe', 'página que não existe']]);
    await visit(student, 'aluno', [['/aluno', 'início'], ['/aluno/agenda', 'agenda'], [`/aluno/aulas/${open.id}`, 'aula aberta'], [`/aluno/aulas/${mine.id}`, 'aula reservada'], [`/aluno/aulas/${full.id}`, 'aula cheia'], ['/aluno/reservas', 'reservas'], ['/aluno/historico', 'histórico'], ['/aluno/planos', 'planos'], ['/aluno/perfil', 'perfil']]);
    await visit(buyer, 'comprador', [['/aluno', 'início'], ['/aluno/planos', 'planos com Pix']]);
    await visit(fresh, 'novato', [['/aluno', 'início'], ['/aluno/reservas', 'reservas'], ['/aluno/historico', 'histórico'], ['/aluno/planos', 'planos'], [`/aluno/aulas/${open.id}`, 'aula']]);
    await visit(admin, 'professor', [['/admin', 'início'], ['/admin/agenda', 'agenda'], ['/admin/aulas/nova', 'criar aula'], [`/admin/aulas/${running.id}`, 'aula de agora'], [`/admin/aulas/${open.id}`, 'aula futura'], ['/admin/presencas', 'presenças'], ['/admin/reservas', 'reservas'], ['/admin/pagamentos', 'pagamentos'], ['/admin/alunos', 'alunos'], [`/admin/alunos/${students[0]}`, 'ficha do aluno'], ['/admin/instrutores', 'professores'], ['/admin/bicicletas', 'bikes'], ['/admin/configuracoes', 'políticas'], ['/admin/relatorios', 'relatórios']]);
  } finally {
    writeFileSync(evidencePath(info, 'layout.json'), JSON.stringify(Object.fromEntries(report), null, 1));
    for (const actor of [admin, student, buyer, fresh, guest]) await actor.close();
  }
  expect([...report].map(([problem, devices]) => `${problem} [${devices.join(', ')}]`)).toEqual([]);
});
