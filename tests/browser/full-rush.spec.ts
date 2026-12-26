// The class everybody wants: many students tap "Confirmar reserva" at the same moment.
import { test, expect } from '@playwright/test';
import { MOBILE, OPEN_POLICIES, createSession, daysFromNow, harnessState, json, reserveApi, setPolicies, signedIn } from './qa-helpers';
import { newStudent } from './full-helpers';

const names = ['Alfa', 'Beta', 'Gama', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Teta'];
test('oito alunos disputam três bikes: três reservas, nenhuma bike repetida, e os outros recebem um aviso claro', async ({ browser }) => {
  test.setTimeout(150000); test.info().annotations.push({ type: 'alunos', description: String(names.length) });
  const state = await harnessState(); const admin = await signedIn(browser, 'admin'); const students: Awaited<ReturnType<typeof newStudent>>[] = [];
  try {
    await admin.page.goto('/admin'); await setPolicies(admin.page, OPEN_POLICIES);
    const session = await createSession(admin.page, state, { title: 'TEST Aula disputada', startsAt: daysFromNow(5, 7), capacity: 3, bikeMode: 'required', bikeIds: state.bikeIds });
    for (const name of names) students.push(await newStudent(browser, `${name} Corrida`, MOBILE));
    // Everybody is looking at the same free map; two of them want the same first bike, and so on.
    await Promise.all(students.map(student => student.page.goto(`/aluno/aulas/${session.id}`)));
    const answers = await Promise.all(students.map((student, index) => reserveApi(student.page, session.id, state.bikeIds[index % 3])));
    const codes = await Promise.all(answers.map(async answer => answer.status() === 200 ? 'ok' : (await answer.json()).error.code as string));
    expect(codes.filter(code => code === 'ok')).toHaveLength(3); for (const code of codes.filter(item => item !== 'ok')) expect(['BIKE_TAKEN', 'SESSION_FULL']).toContain(code);
    const roster = (await json(await admin.page.request.get(`/api/v1/admin/reservations?sessionId=${session.id}`))).data.items as { status: string; bikeId: string }[];
    expect(new Set(roster.filter(item => item.status === 'confirmed').map(item => item.bikeId)).size).toBe(3);

    // Whoever lost the race sees the full class and the waiting list, not an error.
    const loser = students[codes.findIndex(code => code !== 'ok')]; await loser.page.reload();
    await expect(loser.page.getByRole('button', { name: 'Entrar na lista de espera' })).toBeVisible();
    await admin.page.goto(`/admin/aulas/${session.id}`); await expect(admin.page.getByText('TEST Aula disputada').first()).toBeVisible();
  } finally { for (const person of [admin, ...students]) { expect(person.issues).toEqual([]); await person.close(); } }
});
