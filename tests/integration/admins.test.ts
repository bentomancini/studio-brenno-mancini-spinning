import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { TestPostgres } from '../helpers/postgres';

const db = new TestPostgres();
beforeAll(async () => { await db.start(); });
afterAll(async () => { await db.stop(); });

async function signUp(email: string) {
  const id = randomUUID();
  await db.rows('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())', [id, email]);
  const [row] = await db.rows<{ role: string; admin: boolean; name: string }>(
    'select r.role, app_private.is_admin($1) as admin, p.full_name as name from app_private.user_roles r join app_private.profiles p on p.id=r.user_id where r.user_id=$1', [id]);
  return row;
}

test('both Studio e-mails start as administrators; any other e-mail is a student', async () => {
  expect(await signUp('Brenno.Mancini@gmail.com')).toEqual({ role: 'admin', admin: true, name: 'Brenno Mancini' });
  expect(await signUp('bentomancini@gmail.com')).toEqual({ role: 'admin', admin: true, name: 'Bento Mancini' });
  expect(await signUp('brenno.mancini@gmail.com.evil.example')).toMatchObject({ role: 'student', admin: false });
  expect(await signUp('outra.pessoa@gmail.com')).toMatchObject({ role: 'student', admin: false });
});

test('an admin role row alone never grants admin to an e-mail outside the list', async () => {
  const id = randomUUID();
  await db.rows("insert into auth.users(id,email,email_confirmed_at) values($1,'intruso@gmail.com',now())", [id]);
  await db.rows("update app_private.user_roles set role='admin' where user_id=$1", [id]);
  expect((await db.rows<{ admin: boolean }>('select app_private.is_admin($1) admin', [id]))[0].admin).toBe(false);
});
