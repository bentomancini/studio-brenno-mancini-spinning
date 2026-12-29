// Every screen of the app on the devices of full-devices-*.spec.ts. One file per group of devices:
// each one creates the same classes and students, and so needs its own fresh database.
import { writeFileSync } from 'node:fs';
import type { Browser, TestInfo } from '@playwright/test';
import { evidencePath } from './qa-helpers';
import { freshBrowser } from './full-helpers';
import { prepare, readOnly, type Actor } from './layout-walk';

type Visit = (actor: Actor, who: string, screens: [string, string][]) => Promise<void>;
export async function everyScreen(browser: Browser, info: TestInfo, report: Map<string, string[]>, device: Parameters<typeof prepare>[1], start: { width: number; height: number }, visitor: (report: Map<string, string[]>) => (actor: Actor, who: string, path: string, name: string) => Promise<void>) {
  const { admin, student, buyer, fresh, running, open, mine, full, students } = await prepare(browser, device, start); const guest = await freshBrowser(browser, start); const one = visitor(report);
  const only = process.env.LAYOUT_ONLY?.split(','); const visit: Visit = async (actor, who, screens) => { for (const [path, name] of screens) if (!only || only.some(part => `${who} ${name}`.includes(part))) await one(actor, who, path, name); };
  try {
    for (const actor of [admin, student, buyer, fresh, guest]) await readOnly(actor.page);
    await visit(guest, 'visitante', [['/', 'início'], ['/entrar', 'entrar'], ['/cadastro', 'cadastro'], ['/recuperar-senha', 'recuperar senha'], ['/redefinir-senha', 'nova senha'], ['/privacidade', 'privacidade'], ['/regras', 'regras'], ['/nao-existe', 'página que não existe']]);
    await visit(student, 'aluno', [['/aluno', 'início'], ['/aluno/agenda', 'agenda'], [`/aluno/aulas/${open.id}`, 'aula aberta'], [`/aluno/aulas/${mine.id}`, 'aula reservada'], [`/aluno/aulas/${full.id}`, 'aula cheia'], ['/aluno/reservas', 'reservas'], ['/aluno/historico', 'histórico'], ['/aluno/planos', 'planos'], ['/aluno/perfil', 'perfil']]);
    await visit(buyer, 'comprador', [['/aluno', 'início'], ['/aluno/planos', 'planos com Pix']]);
    await visit(fresh, 'novato', [['/aluno', 'início'], ['/aluno/reservas', 'reservas'], ['/aluno/planos', 'planos'], [`/aluno/aulas/${open.id}`, 'aula']]);
    await visit(admin, 'professor', [['/admin', 'início'], ['/admin/agenda', 'agenda'], ['/admin/aulas/nova', 'criar aula'], [`/admin/aulas/${running.id}`, 'aula de agora'], [`/admin/aulas/${open.id}`, 'aula futura'], ['/admin/presencas', 'presenças'], ['/admin/reservas', 'reservas'], ['/admin/pagamentos', 'pagamentos'], ['/admin/alunos', 'alunos'], [`/admin/alunos/${students[0]}`, 'ficha do aluno'], ['/admin/instrutores', 'professores'], ['/admin/bicicletas', 'bikes'], ['/admin/configuracoes', 'políticas'], ['/admin/relatorios', 'relatórios']]);
  } finally {
    writeFileSync(evidencePath(info, `layout-${start.width}.json`), JSON.stringify(Object.fromEntries(report), null, 1));
    for (const actor of [admin, student, buyer, fresh, guest]) await actor.close();
  }
}
export const lines = (report: Map<string, string[]>) => [...report].map(([problem, devices]) => `${problem} [${devices.join(', ')}]`);
