import { expect, test } from 'vitest';
import { isMicrosoftMail } from '@/lib/ui/mail';

test('Hotmail and its other names, in any country; never a domain that only looks like it', () => {
  for (const email of ['a@hotmail.com', 'A@Hotmail.com.br', 'a.b@outlook.com', 'a@outlook.com.br', 'a@live.com', 'a@msn.com', ' a@hotmail.fr ']) expect(isMicrosoftMail(email), email).toBe(true);
  for (const email of ['a@gmail.com', 'hotmail.com@gmail.com', 'a@nothotmail.com', 'a@hotmail.com.evil.example', 'a@hotmail', '']) expect(isMicrosoftMail(email), email).toBe(false);
});
