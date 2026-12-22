# Modelos de e-mail de conta (Supabase Auth)

Gerados por `npx tsx scripts/build-email-templates.ts` a partir de `src/lib/email/layout.ts`
(o mesmo visual dos avisos do app). Não edite os `.html` à mão: mude o script e gere de novo.

## Como instalar

Supabase → **Authentication → Emails → Templates**. Para cada aba, troque o **Subject** e cole
o conteúdo do arquivo inteiro no corpo (aba *Source*), depois **Save**.

| Aba no Supabase | Arquivo | Assunto (Subject) |
| --- | --- | --- |
| Confirm signup | `confirmation.html` | Confirme seu e-mail · Studio Brenno Mancini |
| Reset password | `recovery.html` | Crie uma nova senha · Studio Brenno Mancini |
| Invite user | `invite.html` | Seu acesso ao Studio Brenno Mancini chegou |
| Magic link | `magic_link.html` | Seu link de acesso · Studio Brenno Mancini |
| Change email address | `email_change.html` | Confirme o novo e-mail · Studio Brenno Mancini |

Os links usam `{{ .ConfirmationURL }}` (o mesmo do modelo padrão), então o fluxo de
confirmação do app não muda.
