// On a phone almost nobody types accents: "joao" has to find "João" (202612280001).
import { afterAll, beforeAll, expect, test } from 'vitest';
import { TestPostgres, type Actor } from '../helpers/postgres';

const db = new TestPostgres(); let admin: Actor;
const create = (resource: 'students' | 'instructors' | 'bikes', body: unknown) => db.as(admin, async client => client.query(
  'select public.studio_command(p_action => $1, p_id => null, p_body => $2::jsonb, p_key => null, p_version => null, p_expected_actor => $3::uuid)', [`admin.${resource}.create`, JSON.stringify(body), admin.userId]));
const search = async (resource: string, term: string) => {
  const { items } = await db.as(admin, async client => (await client.query('select public.studio_catalog_search($1,$2,30,0) result', [resource, term])).rows[0].result) as { items: { fullName?: string; name?: string; label?: string }[] };
  return items.map(item => item.fullName ?? item.name ?? item.label);
};

beforeAll(async () => {
  await db.start(); admin = await db.actor('admin', { full_name: 'Admin' });
  for (const [fullName, contactEmail] of [['João Pedro Conceição', 'jp@example.invalid'], ['ÂNGELA Muñoz', 'angela@example.invalid'], ['Zé', null], ['Marina Lopes', 'marina@example.invalid']]) await create('students', { fullName, contactEmail, phone: null });
  await create('instructors', { name: 'José Antônio', bio: null }); await create('bikes', { label: 'Reserva é 12' });
});
afterAll(async () => { await db.stop(); });

test('students are found with or without accents, in any case', async () => {
  for (const term of ['joao', 'JOAO', 'João', 'JOÃO', 'joa\u0303o', 'conceicao', '  pedro conc ']) expect(await search('students', term), term).toEqual(['João Pedro Conceição']);
  for (const term of ['angela', 'Ângela', 'munoz']) expect(await search('students', term), term).toEqual(['ÂNGELA Muñoz']);
  expect(await search('students', 'ze')).toEqual(['Zé']);
  expect(await search('students', 'marina@example')).toEqual(['Marina Lopes']);
  expect(await search('students', 'joana')).toEqual([]);
});

test('teachers and bikes too', async () => {
  expect(await search('instructors', 'jose antonio')).toEqual(['José Antônio']);
  expect(await search('bikes', 'reserva e')).toEqual(['Reserva é 12']);
});

test('every accented letter has its plain pair', async () => {
  for (const letter of 'ÁÀÂÃÄÅáàâãäåÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ') {
    await create('students', { fullName: `Letra x${letter}x`, contactEmail: null, phone: null });
    const plain = letter.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    expect(await search('students', `letra x${plain}x`), letter).toContain(`Letra x${letter}x`);
  }
});
