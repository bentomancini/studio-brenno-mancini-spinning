# Configuração e operação local

## Runtime e dependências

Node 22.13+/24, npm 10/11; Next 16.4.3, React 19.3.1, TypeScript 5.9.3, Supabase SSR 0.12.7/JS 2.118.0, Zod 4.6.7. PostgreSQL/Supabase alvo: 17; testes portáteis usam PostgreSQL **18.6 nativo** (`embedded-postgres`, somente dev). Não usar a fixture `tests/helpers/auth-schema.sql` em um Supabase real: ela substitui apenas o contrato mínimo do schema de identidade nos testes SQL.

`npm ci --ignore-scripts` respeita o lock. `.npmrc` desabilita lifecycle scripts de dependências por padrão; não desabilita `npm run build/test`. Os binários nativos das plataformas são dependências opcionais com integridade no lock. O helper de teste reidrata links do pacote PostgreSQL dentro do diretório de dependências se necessário; não cria usuário de sistema e não requer instalação/admin. Se faltar biblioteca nativa, inspecionar o erro/pacote antes de liberar scripts específicos; não usar `npm audit fix --force` ou habilitar todos indiscriminadamente.

### Particularidade encontrada no executor Windows

No volume `D:` deste ambiente, npm instalou metadados mas travou na materialização, inclusive npm 10 e `npm ci`; junction também retornou `Incorrect function`. Instalação no temp autorizado em `C:` funcionou. Não foi alterado o app Android em `D:\ds2\mobile\Motivation`.

Workaround reproduzível, **não requisito do produto** (ajustar usuário/temp em outra máquina):

```powershell
# Rodar com workdir do repositório correto; target deve ter parent existente em TEMP.
Test-Path -LiteralPath "C:\Users\bento\AppData\Local\Temp\opencode"
node scripts/verification-snapshot.mjs "C:\Users\bento\AppData\Local\Temp\opencode\studio-verification"
# Executar os próximos comandos com workdir=...\studio-verification, sem cd interno:
npm ci --ignore-scripts
npm run typecheck
npm run lint
npm test
npm run build
npm run test:runtime
```

O gerador copia somente fontes/migrações/testes/configs/documentação allowlisted, nunca `.env`, dados, `.git`, `node_modules` ou builds, e imprime hash SHA-256 da origem. Editar sempre o repositório, refazer snapshot e testar; não devolver patches de um snapshot antigo. Em filesystem normal usar o próprio repositório.

## Variáveis (apenas servidor)

Criar `.env.local` manualmente a partir dos nomes de `.env.example`, sem commitar valores. Nunca usar aliases `NEXT_PUBLIC_*` destas chaves.

| Nome | Uso |
|---|---|
| `APP_ENV` | `development`, `test` ou `production`, obrigatório |
| `APP_ORIGIN` | origem exata, sem `/` final; comparação CSRF e redirects fixos |
| `SUPABASE_URL` | endpoint **primário** da Data API/Auth, não réplica/cache |
| `SUPABASE_PUBLISHABLE_KEY` | publishable ou anon key do ambiente |
| `SUPABASE_SERVICE_ROLE_KEY` | somente bridge Auth/rate limit/convites; nunca fluxo normal de reservas |
| `RATE_LIMIT_SECRET` | aleatório independente, mínimo 32 caracteres; HMAC dos buckets, não senha/JWT |
| `TRUSTED_CLIENT_IP_HEADER` | opcional; somente se ingress confiável remover/substituir esse header. Na Vercel pode ficar vazio: o app usa `x-vercel-forwarded-for`, que ela mesma escreve |
| `BREVO_API_KEY` | opcional; chave da **API** transacional da Brevo (não a senha SMTP). Sem ela, e-mails de notificação são pulados |
| `NOTIFY_SENDER_EMAIL` | opcional; remetente verificado na Brevo (padrão `studiobrennomancini@gmail.com`) |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | opcional; par Web Push (`npx web-push generate-vapid-keys`). Sem ele, push é pulado e `GET /api/v1/notifications/vapid-public-key` responde 503 |
| `VAPID_SUBJECT` | `mailto:studiobrennomancini@gmail.com` |
| `NOTIFY_CRON_SECRET` | ≥ 32 caracteres aleatórios; Bearer de `/api/cron/notifications` (mesmo valor no Vault). `CRON_SECRET` (Vercel Cron) também é aceito |

Desenvolvimento exige origem de aplicação loopback; teste exige também Supabase loopback. Produção exige HTTPS para ambas as URLs, cookies `Secure`. Isso não substitui isolamento de projetos/chaves/bancos por ambiente. Um build otimizado pode ser testado localmente com `APP_ENV=test`; `NODE_ENV=production` não autoriza uso de dados de produção. Configuração é lida sob demanda, não durante importação/build.

Limites por ação e por minuto: 60 tentativas por IP e 6 por e-mail (reset/confirm só têm IP). Sem header de IP confiável, todos compartilham o bucket `unknown`, com 300. O Supabase tem limites próprios **por IP** e, como o app chama o Auth pelo servidor, todos os alunos contam como um só: em *Authentication → Rate Limits*, deixar cadastros/entradas e verificações de link em 300 por 5 minutos e renovações de sessão em 1000 (os padrões são 30, 30 e 150). Quando ele recusa (429), o app pede para esperar; não diz que a senha ou o link estão errados.

## Supabase local real (Docker disponível)

Instalar a CLI Supabase conforme documentação do fornecedor no ambiente de desenvolvimento (não instalar software de sistema sem autorização). No repositório, após verificar Docker:

```powershell
supabase start
# LOCAL, destrutivo para os dados desse stack local:
supabase db reset --local
supabase status
```

`supabase/config.toml` expõe **somente `public`**, sem `app_private`, seed desativada e confirmação de e-mail habilitada. CLI/stack devem ser homologados: esta execução não tinha Docker/CLI. `db reset` executa as três migrações em ordem e destrói dados do stack local; não usar com produção/URLs remotas. Para banco já em uso, usar controle de migrações da CLI e revisar o diff; não reaplicar SQL arbitrariamente nem editar migrações já aplicadas. Este lote não executa deploy/push/db remoto.

Preencher chaves **locais** do `supabase status` fora do Git; `npm run dev`. Não colar saída com segredos em issues/logs. Se sem Docker, `npm test` fornece banco SQL isolado real, mas **não** provedor de login em funcionamento para o app.

## Auth, callbacks e SMTP

- Auth é gerenciado pelo Supabase, sem hash de senha/JWT próprio. Ajustar política de senha do provedor ao contrato do BFF (mínimo 6 caracteres, o menor valor aceito pelo Supabase, em *Authentication → Providers → Email → Minimum password length*; máximo de entrada 128), confirmação de e-mail e expiração/rotatividade de refresh tokens. JWT local configurado para 900s. Recomenda-se MFA para administradores; **enrollment/challenge/obrigatoriedade de MFA ainda não implementados neste lote**, não habilitar uma exigência sem preparar o fluxo de step-up do frontend/BFF.
- Allowlist de redirects: origem exata + `/auth/callback`, `/auth/callback?flow=recovery` e `/auth/confirm` para convites. Sem curingas de domínio em produção. Cadastro usa PKCE normal; recuperação usa **outro namespace de cookies/verifier**, somente iniciado por `resetPasswordForEmail`.
- Recovery PKCE precisa do mesmo navegador/contexto que iniciou a solicitação. Código/verifier expirado, ausente ou repetido não cria grant. Alternativa cross-device: template com token hash + confirmação explícita POST, verificando `type=recovery` no provedor.
- Configurar SMTP real no projeto de homologação/produção, remetente e URLs corretas. Mailpit/Inbucket local não prova entrega de e-mail real. Testar spam/delivery/expiração/replay e redaction de logs no ingress.
- **Convites** via Auth Admin não usam PKCE de navegador: configurar template de convite para a origem confiável `/auth/confirm?token_hash={{ .TokenHash }}&type=invite`. Para alternativa de cadastro/recuperação, usar `type=signup`/`type=recovery`, respectivamente. Não usar `{{ .Token }}` nem encaminhar access/refresh tokens ao frontend.
- `GET /auth/confirm` mostra um documento HTML acessível, sem scripts, e não consome tokens (robôs de e-mail não ativam a conta). POST exige Origin exata e prova do provedor. No frontend, sucesso redireciona via `/auth/result` para caminhos fixos `/aluno` ou `/redefinir-senha`; erro mantém status HTTP e oferece navegação HTML. Flags de handoff não autorizam acesso. O reset ainda exige a prova/grant no BFF. Login com senha segue via BFF; nenhum token em JSON/localStorage.
- Reset exige sessão do namespace recovery **e** grant curto emitido depois de PKCE/OTP de recuperação verificado. Grant vale 10 minutos, não é renovável por replay e é consumido antes da chamada externa. Falha após consumo exige nova recuperação; não existe transação distribuída com o provedor. Revogação é fail-closed e também cobre sessões antigas ainda não registradas no domínio.

### Primeiro administrador (operador, sem endpoint de promoção)

1. Cadastrar/confirmar a identidade pelo fluxo Auth do ambiente. Obter o UUID em ferramenta administrativa restrita. Nunca criar senha padrão ou definir senha de aluno.
2. Em conexão SQL de **operador do banco correto**, verificar o projeto/ambiente e executar a transação abaixo, substituindo somente o UUID. Não automatizar por endpoint público, metadata ou API de aluno.

```sql
begin;
do $$
declare target uuid := '00000000-0000-0000-0000-000000000000'; -- SUBSTITUIR explicitamente
begin
  if not exists(select 1 from auth.users a join app_private.profiles p on p.id=a.id
    where a.id=target and a.email_confirmed_at is not null and p.active) then
    raise exception 'Identidade confirmada/ativa não encontrada';
  end if;
  update app_private.user_roles set role='admin' where user_id=target;
  update app_private.profiles set auth_revoked_before=clock_timestamp() where id=target;
  update app_private.session_guards set revoked_at=coalesce(revoked_at,now()) where user_id=target;
  insert into app_private.audit_events(actor_id,action,resource_id) values(null,'operator.admin_promoted',target);
end $$;
commit;
```

3. Fazer novo login. Rebaixamento usa procedimento igualmente restrito/auditado, nunca `user_metadata`. Não usar `studio_owner` como login de aplicação; ele é `NOLOGIN/NOSUPERUSER/NOBYPASSRLS`.

## Ativação de regras e inventário

`GET/PATCH /api/v1/admin/settings` com `If-Match` atualiza o objeto completo `policies`. Cada política tem `mode=unconfigured|unrestricted|restricted`.

| Política | Restrição suportada |
|---|---|
| `bookingWindow` | `minNoticeMinutes`, `maxAdvanceMinutes` explícitos |
| `cancellation` | `minNoticeMinutes` explícito |
| `eligibility` | `maxActiveReservations` em sessões `published` (não mede pagamentos/créditos) |
| `adminOnBehalf` | `restricted` com `allowed:false` nega; `unrestricted` permite agir pelo aluno sem ignorar as demais regras |

`unrestricted` significa decisão explícita **sem aquela restrição**, não um default. Sem configurar as três primeiras políticas, publicar/reservar/cancelar pelo aluno é bloqueado. `adminOnBehalf` pendente bloqueia somente essas ações administrativas; CRUD de agenda e cancelamento da aula permanecem disponíveis. Os números vistos nos testes são **sintéticos**, nunca configuração aprovada para o estúdio. Não há endpoint de planos/financeiro/espera.

Aulas exigem fuso IANA explícito, início/fim com offset, instrutor ativo e inventário de bikes definido pelo operador. Publicação exige bikes ativas suficientes para a capacidade, mesmo em `bikeMode=none`: inventário físico não significa atribuição automática. `required` exige bike na reserva; `none` proíbe escolha. Sobreposição de recursos de aulas publicadas é rejeitada (intervalos `[início,fim)`). Não é gerada uma planta ou contagem presumida do estúdio.

## Integração real opt-in

Com Supabase **local isolado**, migrações executadas, variáveis `APP_ENV=test` e BFF já iniciado com as mesmas chaves:

```powershell
npm run test:provider
```

Cria identidades `example.invalid` de teste, usa Admin local para confirmar e gerar OTP real, valida BFF, sessão, logout contra RPC direta e reset. Não verifica SMTP delivery, não apaga histórico/identidade com hard delete e não é executado implicitamente por `npm test`. Ao terminar, descartar/resetar **somente** esse stack local. Dados/identidades de produção não são necessários nem permitidos para esses testes.

## Migrations em produção (Supabase)

O push para o GitHub publica o código na Vercel, mas **não** altera o banco. Cada arquivo novo em `supabase/migrations/` precisa ser aplicado uma vez, em ordem de nome, pelo SQL Editor do Supabase (ou `supabase db push` com a CLI vinculada), **antes** de publicar o código que depende dele.

| Migration | Situação |
|---|---|
| `202611290001_plans.sql` | Planos e pagamentos Pix. Aplicada em 29/11/2026. |
| `202611290002_timezone_lookup_once.sql` | Valida o fuso uma vez por transação. Séries semanais longas passavam do limite de 8 s do Supabase. Aplicada em 30/11/2026. |
| `202611300001_restrict_function_owner.sql` | SEC-01: funções e tabelas privadas passam ao papel restrito `studio_owner`. No Supabase gerenciado (Auth com RLS) ela não altera nada e emite um NOTICE: risco aceito, ver a revisão de segurança. Onde for aplicável, tem autoteste interno; se algo falhar, nada é aplicado. **Rode de novo ao fim de toda migration futura** que crie objetos em `app_private` ou RPCs `studio_*`: ela é idempotente e reatribui o dono. |
| `202612100001_active_reservations_health_housekeeping.sql` | Reservas ativas ignoram aulas encerradas, admin cancela fora da janela, `cancelUntil`/`bikeLabel`, `studio_health()` e `housekeeping()` (agendada via pg_cron se disponível). |
| `202612100002_notifications.sql` | Notificações (outbox, push, preferência de e-mail) e agendamento a cada 5 min via pg_cron + pg_net + Vault, se os segredos já existirem. |
| `202612110001_payments_reports_privacy.sql` | Pagamentos, relatórios e privacidade (LGPD). |
| `202612110002_waitlist_more_notifications.sql` | Lista de espera e novos avisos. |
| `202612110003_only_pix_payments.sql` | Só Pix e cortesia em pagamentos novos. |
| `202612140001_bike_unavailable.sql` | Bike "indisponível" (fica no mapa, não pode ser reservada; admin liga/desliga em Admin → Bicicletas). **Na primeira execução** completa o Studio até 12 bikes no mesmo padrão de nome das atuais, deixa a 12 indisponível, coloca as bikes novas nas aulas futuras e sobe a capacidade delas até o número de bikes disponíveis. Rodar de novo não muda dados. O código novo funciona antes dela (só o botão de indisponível falha), mas aplique antes ou junto do deploy. |
| `202612150001_asaas_boleto_card.sql` | Boleto e cartão pelo Asaas: links de pagamento por pedido (`asaas_links`), eventos do webhook gravados uma vez (`asaas_events`), formas `boleto`/`card`, parcelamento máximo do cartão (admin, começa à vista) e `boleto` no relatório. RPC `studio_asaas` só para o servidor (service_role). **Aplique antes** de configurar `ASAAS_API_KEY` na Vercel. |
| `202612200001_bug_fixes.sql` | Correções da verificação geral: marcar bike indisponível baixa a capacidade das aulas futuras com ela (nunca abaixo das reservas) e aula futura publicada não fica com capacidade acima das bikes reserváveis (`BIKE_CAPACITY_CONFLICT`); Asaas sinaliza pagamento em dobro, libera pedido recusado que foi pago e lista links de pedidos encerrados para desativar; desfazer um mensal puxa os mensais encadeados; anonimizar cancela pedidos pendentes; "Concluída" só para aula publicada que já começou. Decisões do Studio: mesmo com "Sem restrição", o aluno não reserva nem cancela pelo app aula que já começou (`SESSION_STARTED`; o admin pode); presença só a partir do início da aula (`ATTENDANCE_TOO_EARLY`). |
| `202612220001_ten_bikes.sql` | O Studio tem **10 bikes**. Só age se houver exatamente 12 bikes ativas numeradas de 1 a 12: nas aulas futuras, reserva confirmada na 11 ou 12 passa para a bike livre de menor número da mesma aula, as bikes 11 e 12 saem do inventário (fica só o vínculo de reserva cancelada, mostrado como indisponível) e a capacidade baixa até as bikes reserváveis (nunca abaixo das reservas). Depois arquiva as bikes 11 e 12. Aulas que já começaram não mudam. Se alguma aula não tiver bike livre para a troca, nada é aplicado e o erro diz qual aula resolver. Rodar de novo não muda dados. Só dados: não precisa de deploy junto. |
| `202612250001_asaas_pix.sql` | Pix automático pelo Asaas: código Pix por pedido em `asaas_links` (método `pix`), webhook acha o pedido por `pixQrCodeId` e só libera se o valor pago cobre o pedido (`amount_mismatch` fica para revisão). Pode ser aplicada antes ou depois do deploy: sem ela, o site continua no Pix manual. |
| `202612260001_class_save_pg17.sql` | Salvar aula no PostgreSQL 17 (produção). Já está incluída na próxima. |
| `202612260002_review_fixes.sql` | Revisão geral: pedido que mostrou o Pix manual não troca de código; último dia do plano vale até 23:59:59 (São Paulo); desfazer pagamento não encurta plano em uso; bike indisponível não vira vaga; lembrete sai de novo se o horário muda; pagamentos do Asaas para conferir no admin; exclusão de dados pode ser concluída; convite pode ser cancelado; admin não arquiva admin. Antes ou depois do deploy. |
| `202612260003_payment_notice_order.sql` | Muita gente ao mesmo tempo: avisos do Asaas e confirmação do admin não travam mais um ao outro; salvar uma aula ficou mais rápido. |
| `202612280001_search_without_accents.sql` | Busca de alunos, professores e bikes sem precisar de acento. |
| `202612290001_prices_first_class.sql` | Preços e prazos de 29/12/2026, aula avulsa (R$ 65,00, 15 dias) e 50% de desconto na primeira compra, só na avulsa e uma vez por aluno. Compras e pedidos já feitos não mudam. Também corrige a trava entre cancelar uma reserva e reservar a mesma aula pela lista de espera. Antes ou depois do deploy; rodar de novo não desfaz preços mudados no painel. |
| `202612290002_teacher_admin.sql` | Professor com acesso de admin e **sem nada de dinheiro**: pagamentos, planos, preços, Pix, parcelas, situação do plano dos alunos e receita só para Bento e Brenno (`app_private.sees_finance`). Rode depois da `202612290001`; se rodar aquela de novo, rode esta em seguida. |
| `202612290003_shared_classes.sql` | Dividir as aulas do pacote de 20 com outra pessoa que tenha conta (`plans.shareable`, `credit_gifts`, `studio_credits`), com aviso por e-mail e no celular para quem recebe (`classes_received`). Quem já tem um pacote de 20 também pode dividir. Rode depois da `202612290002`; antes ou depois do deploy (até lá a opção não aparece) |
| `202612300001_teacher_needs_plan.sql` | O professor só reserva para aluno com plano válido ou aulas restantes. Bento e Brenno continuam reservando para qualquer aluno. Rode depois da `202612290003`; se rodar aquela de novo, rode esta em seguida. Antes ou depois do deploy. |
| `202612300002_class_moved_notice.sql` | O Studio mudou o dia ou o horário de uma aula: quem já reservou é avisado por e-mail e no celular (`session_moved`). Rode depois da `202612290003`; se rodar aquela de novo, rode esta em seguida. Antes ou depois do deploy (sem ela os outros avisos continuam saindo e este não). |
| `202701010001_monthly_absences.sql` | Mensal ilimitado: o aluno é avisado na 1ª e na 2ª falta sem cancelar do mês; na 3ª as reservas ficam pausadas por 7 dias (`absence_notice`, `ABSENCE_PAUSE`) e, depois da pausa, a contagem recomeça. Quem rodou a primeira versão deste arquivo (pausa só uma vez por mês) roda de novo. Só contam aulas a partir do momento em que ela roda pela primeira vez. Depende de marcar “Faltou” nas aulas. Rode depois da `202612300002`; se rodar de novo a `202612290003`, a `202612300001` ou a `202612300002`, rode esta em seguida. Antes ou depois do deploy (sem ela nada é contado e os outros avisos continuam saindo). |

### Pix automático (Asaas)

Usa a mesma chave de API e o mesmo webhook do boleto e cartão (abaixo). Precisa também de: a migration acima, uma **chave Pix ativa na conta do Asaas** (de preferência aleatória, porque quem paga pode vê-la) e, em produção, a chave de API da **conta real** (com a de sandbox o Pix automático fica desligado). A situação aparece em Admin → Pagamentos → Planos e Pix.

### Boleto e cartão (Asaas)

**Desligados desde 31/12/2026: o site mostra só o Pix** (alternativa pronta e também desligada: Mercado Pago, abaixo). Na conta do Studio, o cartão era recusado e o boleto falhava na página do Asaas. Para ligar de novo, quando o Asaas resolver: na Vercel, `ASAAS_BOLETO_CARD` = `on` em *Environment Variables* e um redeploy (sem mudar código). O Pix automático e o webhook não dependem disso: um boleto já emitido ainda libera o plano se for pago.

1. Aplique `202612150001_asaas_boleto_card.sql`.
2. Teste primeiro no **sandbox**, só no seu computador ou em um site de teste (conta separada em sandbox.asaas.com). Em *Integrações → Chaves de API*, gere a chave (começa com `$aact_hmlg_`).
3. Gere um token para o webhook: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
4. Na Vercel, em *Environment Variables*: `ASAAS_API_KEY` (a chave **sem o `$` inicial**) e `ASAAS_WEBHOOK_TOKEN` (o token). Faça um redeploy.
5. No painel do Asaas, em *Integrações → Webhooks*, crie um webhook com URL `https://SEU-DOMINIO/api/webhooks/asaas`, versão da API v3, envio sequencial, o mesmo token em "Token de autenticação" e os eventos de cobrança: `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_REFUNDED`, `PAYMENT_PARTIALLY_REFUNDED`, `PAYMENT_CHARGEBACK_REQUESTED`, `PAYMENT_CHARGEBACK_DISPUTE`, `PAYMENT_AWAITING_CHARGEBACK_REVERSAL`.
6. Para ir à produção: repita 2 a 5 na conta real (chave `$aact_prod_`), com um **token novo** no webhook. Uma chave de produção só funciona com `APP_ENV=production`; e uma chave de sandbox **não** funciona lá: o site não mostra boleto, cartão nem Pix automático e ignora os avisos de pagamento, porque dinheiro de teste liberaria planos de verdade.

O aluno vê "Pagar com boleto" e "Pagar com cartão" abaixo do Pix, paga na página do Asaas (informa os próprios dados lá) e o plano é liberado pelo webhook. Estornos, contestações, pagamentos em dobro e valores menores aparecem em Admin → Pagamentos, em "pagamentos para conferir" (também na auditoria `payment.asaas.review` e no log `ASAAS_EVENT_REVIEW`). Sem `ASAAS_WEBHOOK_TOKEN` nada do Asaas é oferecido ao aluno.

### Boleto e cartão (Mercado Pago)

Alternativa ao Asaas **só para boleto e cartão**; o Pix automático continua no Asaas. Desligado enquanto `MERCADOPAGO_BOLETO_CARD` não for `teste` ou `on`. Não tem migration: usa as mesmas funções e tabelas do Asaas (`studio_asaas`, `asaas_links`, `asaas_events`), com o prefixo `mp_` nos códigos do Mercado Pago. Se os dois estiverem ligados, vale o Mercado Pago.

1. Conta Mercado Pago no CNPJ do Studio, com os dados aprovados. Em *Suas integrações*, crie uma aplicação do tipo **Checkout Pro** e ative as credenciais de produção.
2. Na aplicação, em *Webhooks → Configurar notificações → Modo produção*: URL `https://SEU-DOMINIO/api/webhooks/mercadopago`, evento **Pagamentos**. Ao salvar, o painel mostra a **assinatura secreta**.
3. Na Vercel, em *Environment Variables* (Production): `MERCADOPAGO_ACCESS_TOKEN` (o Access Token de produção, começa com `APP_USR-`), `MERCADOPAGO_WEBHOOK_SECRET` (a assinatura secreta) e `MERCADOPAGO_BOLETO_CARD` = `teste`. Redeploy.
4. Admin → Pagamentos → Planos e Pix deve dizer "Mercado Pago em teste". Agora **só Bento e Brenno** veem boleto e cartão, em Planos na área do aluno; os alunos continuam só com o Pix.
5. Faça um pagamento **de verdade** com cartão e outro com boleto. Em cada um, o plano tem de ficar ativo sozinho e o e-mail "pagamento confirmado" chegar. Depois devolva pelo Mercado Pago e desfaça em Admin → Pagamentos → Pedidos.
6. Deu certo nos dois: troque para `MERCADOPAGO_BOLETO_CARD` = `on` e faça um redeploy. Para esconder de novo, apague a variável (o que já foi emitido continua liberando o plano se for pago; não apague a chave nem a assinatura).

O parcelamento máximo é o mesmo campo do admin. No parcelado, os juros são do aluno, a não ser que a conta do Mercado Pago ofereça parcelamento sem juros. Se um aviso não chegar, o job de 5 em 5 minutos confere os pagamentos do último dia no Mercado Pago e libera quem pagou.

Fora de `APP_ENV=production` só funciona a chave de uma **conta de teste** (vendedor) do Mercado Pago, e em produção só a de uma conta real: as duas começam com `APP_USR-`, então o servidor pergunta ao Mercado Pago de quem é a chave antes de abrir a primeira página de pagamento.

**Ainda não foi provado contra o Mercado Pago real**: os testes usam um substituto local. O que só o passo 5 confirma: a assinatura do webhook chegando pela Vercel, as formas escondidas na página deles e o encerramento da página depois de pago.

Cada arquivo roda numa única transação (`begin`/`commit`): em caso de erro, o banco fica como estava. As migrations de 2026-12-10 em diante já reatribuem o dono quando `studio_owner` existe; não é preciso rodar `202611300001` de novo depois delas.

## Notificações (e-mail + push)

Fluxo: o cancelamento de aula grava o aviso na mesma transação (`app_private.notification_outbox`); a cada 5 min o Supabase chama `POST /api/cron/notifications`, que enfileira lembretes (2 h antes), envia e-mail (API Brevo) e push (Web Push/VAPID) e confirma cada item. Ao cancelar uma aula, o BFF já dispara um envio imediato (best effort, até 5 s).

1. **Vercel → Environment Variables (Production)**: `BREVO_API_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `NOTIFY_CRON_SECRET` (gerar com `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`). `SUPABASE_SERVICE_ROLE_KEY` já existe e é usada pelo despacho. Redeploy.
2. **Supabase → Database → Extensions**: habilitar `pg_cron` e `pg_net` (a migration tenta criá-las se estiverem disponíveis).
3. **Supabase → SQL Editor**, como `postgres` (o segredo é o MESMO valor de `NOTIFY_CRON_SECRET`):

```sql
select vault.create_secret('https://studio-brenno-mancini-spinning.vercel.app/api/cron/notifications', 'studio_notify_url', 'Studio: URL do despacho de notificações');
select vault.create_secret('COLE-AQUI-O-NOTIFY_CRON_SECRET', 'studio_notify_secret', 'Studio: Bearer do despacho de notificações');
select app_private.schedule_notifications();   -- deve responder 'scheduled: studio-notifications every 5 minutes'
```

Trocar segredo depois: `select vault.update_secret((select id from vault.secrets where name = 'studio_notify_secret'), 'NOVO-VALOR');` (vale na próxima execução; não é preciso reagendar). Conferir: `select jobname, schedule, active from cron.job;` e `select status_code, created from net._http_response order by created desc limit 5;` (200 esperado; 401 = segredo divergente; 503 = variável ausente na Vercel). Pausar: `select cron.unschedule('studio-notifications');`. O texto do job não contém o segredo: ele lê o Vault a cada execução.

Sem `BREVO_API_KEY` ou sem VAPID, o respectivo canal é marcado como pulado (`last_error` `email:unconfigured`/`push:unconfigured`) e o outro continua. Itens são abandonados após 5 tentativas ou 24 h; o outbox é apagado após 30 dias pela `housekeeping()`.

## Testes de navegador completos

`npm run test:browser` roda a suíte principal. `npm run test:browser:all` roda **todos** os arquivos de `tests/browser`, cada um com um banco de teste novo, porque os testes compartilham a aula, a bicicleta e as contas de teste e alteram esse estado. O CI usa `test:browser:all`.