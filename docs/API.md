# Contrato HTTP v1

Fora da base: `POST|GET /api/cron/notifications` exige `Authorization: Bearer <NOTIFY_CRON_SECRET|CRON_SECRET>` (≥ 32 caracteres, comparação em tempo constante); 401 sem/errado, 503 se não configurado ou falha; 200 `{ok, claimed, emailSent, pushSent, skipped, failed, batches}` sem dados pessoais, `no-store`. `GET /api/health` (público, sem cookies/sessão) responde `200 {"ok":true}` ou `503 {"ok":false}` sem detalhes, sempre `Cache-Control: no-store`. Chamado diariamente pelo Vercel Cron (`vercel.json`, 09:00 UTC) para manter o projeto Supabase free ativo.

Base `/api/v1`, JSON. Operações atuais retornam `200` com `{ "data": ..., "requestId": "uuid" }`; aceitação de cadastro/recuperação **não comprova** envio/entrega de e-mail. Sem CORS público. Toda mutação cookie-auth (inclusive login/logout) exige `Origin` exatamente igual a `APP_ORIGIN` e rejeita `Sec-Fetch-Site: cross-site`. JSON até 256 KiB, objetos estritos, UUIDs e paginação validados no servidor/banco. Formulário mínimo de confirmação usa até 4 KiB.

Respostas privadas e erros: `Cache-Control: private, no-store, max-age=0`, `Pragma: no-cache`, `Vary: Cookie, Origin`. Nenhum access/refresh token em JSON ou storage do browser. Cookies HttpOnly, SameSite=Lax, Path=/, Secure em produção, sem Domain compartilhado. Refresh é executado pelo client SSR **por requisição**, com cookies atualizados na própria resposta; não há singleton de sessão nem refresh em service worker.

## Identidade e aluno

| Método/rota | Corpo/consulta e semântica |
|---|---|
| POST `/auth/signup` | `{email,password,fullName,acceptTerms:true,termsVersion}` (`signupWithTerms`); `acceptTerms` precisa ser `true` e `termsVersion` igual a `TERMS_VERSION` (`'2026-12-11'`), senão 422 sem chamar o provedor. A versão vai em `raw_user_meta_data.terms_version` e o trigger `studio_auth_user_terms` grava `terms_version` + `terms_accepted_at` (hora do servidor). Só papel aluno, confirmação conforme provedor |
| POST `/auth/resend` | `{email}`; envia de novo o e-mail do cadastro. Resposta igual (`{accepted:true}`) exista a conta ou não, já confirmada ou não; o provedor recusa um segundo envio ao mesmo endereço em menos de 60 s e isso não é dito. 503 `RESEND_UNAVAILABLE` se o provedor falhar |
| POST `/auth/login` | `{email,password}`; valida provedor + registra guard; retorna userId/role/studentId |
| POST `/auth/recovery` | `{email}`; resposta genérica para conta válida/inexistente |
| POST `/auth/confirm` | `{tokenHash,type:signup|invite|recovery}`; prova verificada com tipo fixo no provedor |
| POST `/auth/reset-password` | `{password}`; sessão recovery + grant válido/único, não sessão comum |
| POST `/auth/logout` | vazio ou `{}`; revoga sessão atual no banco antes do signOut local do provedor |
| GET `/session` | `{userId,role,studentId}`; não retorna JWT/metadata |
| GET `/me` | perfil próprio, e-mail da identidade, papel do banco, versão e `termsVersion`/`termsAcceptedAt` (null se ainda não aceitou) |
| PATCH `/me` | `{fullName?,phone?}` + `If-Match`; não altera e-mail de login/papel/active/IDs; resposta igual ao GET |
| POST `/me/terms` | `{termsVersion}` (= `TERMS_VERSION`) + `X-Expected-Actor`; para quem já tinha conta (ou nova versão). Repetir a mesma versão mantém a data do primeiro aceite. Retorna `TermsDTO` `{termsVersion,termsAcceptedAt}` |
| GET `/me/export` | **arquivo** `meus-dados-studio.json` (`Content-Disposition: attachment`, `application/json; charset=utf-8`, `no-store`), sem envelope `{data}`: `MyDataExportDTO` com conta (e-mail, nome, telefone, papel, aceite, lembretes), cadastro de aluno, reservas com presença, pagamentos e aparelhos push (sem chaves). Só dados do próprio usuário |
| GET `/me/reservations` | `history=true|false`, `sessionId`, `limit`, `offset` |
| GET `/reservations/:id` | somente própria; ID de outro aluno retorna 404 |
| GET `/me/operations/:key` | somente operações do ator; `not_observed` ou resultado original + recurso atual |
| GET `/me/notifications` | `NotificationPrefsDTO` `{emailReminders, pushSubscriptions}` |
| GET `/me/billing/asaas` | `{enabled, provider?, pixAuto, cardMaxInstallments}`: boleto/cartão disponível **para esta pessoa** e na página de quem (`asaas` ou `mercadopago`), Pix automático e parcelamento máximo |
| POST `/me/billing/asaas-pix` | corpo vazio + `X-Expected-Actor` → `{payload}`: código Pix do Asaas para o pedido pendente do próprio aluno (reaproveita o que já existe; não cria nem troca pedido). `payload: null` = o pedido fica no Pix manual (Asaas fora do ar, ou o aluno já viu o código manual: `PaymentDTO.manualPix`). 409 sem pedido, 503 desligado, 502 Asaas fora e sem chave manual |
| GET `/me/billing` | plano atual, pagamentos e `plans` com o preço **deste** aluno em `effectivePriceCents`; `firstPurchase: true` = já com o desconto da primeira compra. `POST /me/billing/checkout` cobra o mesmo valor. `membership.pausedUntil` (também em `/admin/memberships`): terceira falta sem cancelar do mês no mensal; até lá o aluno e o professor recebem 409 `ABSENCE_PAUSE` ao reservar aula dentro da validade do mensal, e as reservas que já existem continuam valendo |
| POST `/me/billing/asaas-checkout` | `{planId, method:'boleto'|'card'}` + `X-Expected-Actor` → `{url}` da página de pagamento do Asaas ou do Mercado Pago, conforme `provider` acima (reaproveita o link da mesma forma e da mesma empresa do pedido pendente) |
| POST `/me/credits/share` | `{paymentId,email,credits}` + `Idempotency-Key` + `X-Expected-Actor` → `ClassesMovedDTO` `{studentName,credits,notified}`. Envia aulas do próprio pacote (`shareable`, hoje só o de 20) para outra conta. 404 `RECIPIENT_NOT_FOUND` (sem conta confirmada ou arquivada), 409 `RECIPIENT_IS_SELF`, `PACK_NOT_SHAREABLE`, `NOT_ENOUGH_CLASSES`; 429 acima de 6 por minuto. Repetir com a mesma chave não envia duas vezes. Quem recebe é avisado por e-mail e no celular (`classes_received`), no máximo 10 avisos por pacote em 24 horas (`notified:false` = sem aviso) |
| POST `/me/credits/:giftId/take-back` | corpo vazio + `X-Expected-Actor` → `ClassesMovedDTO`: devolve para quem comprou só as aulas ainda não usadas nem reservadas (`credits` 0 = nada voltou). O que foi enviado e recebido vem em `membership.shared` `{given,received}` de GET `/me/billing` e GET `/admin/memberships` |
| PATCH `/me/notifications` | `{emailReminders:boolean}` + `X-Expected-Actor`; desliga só **lembretes** por e-mail (aviso de aula cancelada sempre vai) |
| POST `/me/notifications/push` | `PushSubscriptionInput` = `PushSubscription.toJSON()` (`{endpoint, expirationTime?, keys:{p256dh,auth}}`) + `X-Expected-Actor`; só endpoints de serviços push de navegador (FCM, Mozilla, WNS, Apple). Idempotente; máx. 10 por usuário (o mais antigo sai); o endpoint passa a pertencer a quem estiver logado no aparelho. Retorna `NotificationPrefsDTO` |
| POST `/me/notifications/push/remove` | `{endpoint}` + `X-Expected-Actor`; remove só se for do próprio usuário |
| GET `/notifications/vapid-public-key` | **público**; `{publicKey}` (chave pública VAPID para `pushManager.subscribe`) ou 503 `PUSH_UNCONFIGURED`. Lida em runtime (não `NEXT_PUBLIC_*`), assim trocar a chave não exige rebuild |

Push (service worker, a cargo do frontend): o payload é JSON `{title, body, url}` com `url` relativa (`/aluno/reservas` para aula cancelada, `/aluno/aulas/<id>` para lembrete).

E-mail de login não tem mutação neste lote (requer fluxo dedicado de troca/reauth do provedor). O aluno pode atualizar nome/telefone. `history=false` lista reservas confirmadas em aulas publicadas que ainda não terminaram (`endsAt` no futuro); `history=true` lista canceladas, aulas `cancelled/completed` e aulas já encerradas; sem `history`, todas. O status da aula não muda automaticamente. O limite `eligibility.maxActiveReservations` conta só reservas ativas (aulas não encerradas).

Callbacks fora da base: `GET /auth/callback?code=...&flow=recovery` (flow omitido no cadastro), `GET/POST /auth/confirm`, `GET /auth/result`. Redirects são fixos à própria origem; query `next`, URLs externas ou caminhos arbitrários nunca são usados. Links são dados sensíveis: configurar ingress/APM para não registrar query de callbacks nem headers Cookie/Authorization.

Handoff de navegador: `/auth/result` responde 303 para `/aluno`, `/redefinir-senha` (`?convite=1` no convite: o aluno cria a primeira senha com o mesmo grant de uso único da recuperação) ou `/entrar?result=invalid_link`, nunca JSON como destino final. Essas flags não concedem sessão/grant. `/auth/confirm` mantém GET não consumidor e POST com Origin/prova; documentos de erro preservam 4xx/503 e não expõem tokens. As rotas JSON `/api/v1/auth/*` permanecem inalteradas.

## Agenda e reservas (autenticadas)

| Método/rota | Contrato |
|---|---|
| GET `/sessions` | `from` inclusivo, `to` exclusivo (ISO com offset), `limit`, `offset`; alunos não leem drafts |
| GET `/sessions/:id` | sessão autenticada; draft para aluno = 404 |
| GET `/sessions/:id/bikes` | inventário e disponibilidade (`available`, `unavailable` = bloqueada pelo Studio), ordenado pelo número, sem identidades dos ocupantes |
| POST `/reservations` | `{sessionId,bikeId?}` + `Idempotency-Key` |
| POST `/reservations/:id/cancel` | vazio/`{}` + `Idempotency-Key` |

`SessionDTO` (`src/contracts/index.ts`): `id,title,instructor{id,name},startsAt,endsAt,timezone,durationMinutes,sessionStatus,capacity,availability,bikeMode,cancelUntil,myReservation,allowedActions{reserve,reasonCode},asOf,version`. `cancelUntil` (ISO ou `null`) = último instante em que o **aluno** pode cancelar (`startsAt - cancellation.minNoticeMinutes` se a política for restrita; `null` se irrestrita); o admin pode cancelar a qualquer momento. `allowedActions` e disponibilidade são orientação de UI, **não autorização/hold**. Reserva (`ReservationDTO`) informa IDs próprios, `bikeId` e `bikeLabel` (ou null), confirmed/cancelled, timestamps, versão e presença separada `unmarked|present|absent`. Não vaza e-mail/telefone de outros alunos. Presença pode permanecer associada ao histórico mesmo após cancelamento posterior; não é transformada em falta automaticamente.

### Idempotência, reconciliação e ambiguidade

Chave de 8–128 caracteres `[A-Za-z0-9_-]`, única por ator em todas as operações de reserva/cancelamento. Operação + ID + JSON canônico são armazenados; ordem de campos JSON não muda a intenção. A mesma chave com intenção diferente retorna `409 IDEMPOTENCY_CONFLICT`. Usar chave nova somente para **nova** intenção.

```json
{
  "outcome": "applied",
  "reference": {"reservationId":"uuid", "sessionId":"uuid"},
  "resource": {"id":"uuid", "status":"confirmed"},
  "replayed": false,
  "currentResource": {"id":"uuid", "status":"confirmed"}
}
```

O DTO acima é abreviado; os objetos reais de reserva incluem os demais campos. Rejeição de negócio tem `outcome=rejected`, `error.code`, referência null, HTTP 409/404, e é **persistida**. Erro HTTP carrega essa operação em `error.operation`. Falha técnica aborta a transação inteira e retorna 503, sem inventar rejeição definitiva.

`GET /me/operations/:key`:

- `{state:"not_observed"}`: resultado não visível; **não** é falha definitiva nem pending persistido. Repetir a mesma operação com mesma chave é seguro.
- `{state:"observed",operation:{...resultado original...},currentResource:{...estado atual...}}`.
- Após criar e depois cancelar, replay da criação devolve o resultado original e `currentResource.status=cancelled`, **nunca recria** a reserva.
- GET é restrito ao ator, no-store e usa endpoint primário; não permitir réplica/cache nesse caminho. A ambiguidade afeta a intenção conflitante da mesma aula, não deve bloquear a agenda inteira no futuro frontend.

## Administração

Todas exigem papel do banco `admin`, além de sessão ativa/conta não arquivada. Consultas de listas usam `limit` (1–100, padrão 30), `offset` (0–100000, padrão 0); ordem estável com UUID como desempate. Offset não é snapshot de lista e pode mudar com inserções concorrentes.

| Recurso | Rotas/campos |
|---|---|
| Alunos | GET/POST `/admin/students`; GET/PATCH/DELETE `/admin/students/:id`; criar `{fullName,contactEmail?,phone?}`, editar allowlist + `restore:true` |
| Convite | POST `/admin/students/:id/invite` + `If-Match`; pré-cadastro não é conta; precisa contactEmail e estar ativo/sem vínculo/convite. POST `/admin/students/:id/invite/cancel` + `If-Match` bloqueia a conta convidada, libera o e-mail e permite convidar de novo (repetível se falhar no meio) |
| Contas sem confirmar o e-mail | GET `/admin/pending-accounts` → `PendingAccountDTO[]` (mais nova primeiro): quem se cadastrou e não abriu o link; convidados ficam de fora. `admin: true` = este e-mail entra como dono ou professor. POST `/admin/pending-accounts/:id/confirm` confirma à mão (repetir não muda nada; 404 se não existe; 409 `ACCOUNT_NOT_PENDING` para convite). Lê e muda direto no Supabase Auth, sem migração. Só Bento e Brenno (403 para o professor) |
| Pagamentos para conferir | GET `/admin/payments/reviews` → `PaymentReviewsDTO`; POST `/admin/payments/reviews/:eventId/resolve` marca como resolvido |
| Instrutores | CRUD `/admin/instructors[/:id]`; `{name,bio?}`, restore opcional; não cria login/painel. O professor só lê (403 nas mudanças) |
| Planos | GET `/admin/billing` → `{billing, plans}`; POST `/admin/plans` e PATCH `/admin/plans/:id` (`If-Match`). `firstPurchasePercent` (1..90 ou null): desconto para o aluno que nunca pagou nada (cortesia não conta); `firstPurchasePriceCents` vem calculado do banco (null = sem desconto, ou a promoção em vigor é melhor). GET `/admin/memberships` diz em `firstPurchase` se o aluno ainda tem direito |
| Parcelamento | GET/PATCH `/admin/billing/installments` `{cardMaxInstallments: 1..12}` (cartão pelo Asaas; cada parcela tem no mínimo R$ 5,00, então pedidos baratos têm menos parcelas) |
| Pix automático | GET `/admin/billing/asaas-pix` `{status}`: `ready` ou o que falta (`off`, `no_webhook`, `sandbox`, `no_key`, `unavailable`, `no_database`) |
| Mercado Pago | GET `/admin/billing/mercadopago` `{status}`: `ready` (todos veem), `testing` (só os responsáveis), `hidden` (pronto, ninguém vê) ou o que falta (`off`, `bad_key`, `no_webhook`, `wrong_account`, `unavailable`) |
| Webhook Mercado Pago | POST `/api/webhooks/mercadopago?data.id=…&type=payment` (fora de `/api/v1`), header `x-signature` feito com `MERCADOPAGO_WEBHOOK_SECRET`; o servidor busca o pagamento na API antes de gravar. 200 para o que foi entendido ou ignorado, 401 assinatura errada, 503 se não leu ou não gravou (eles reenviam) |
| Webhook Asaas | POST `/api/webhooks/asaas` (fora de `/api/v1`), header `asaas-access-token` = `ASAAS_WEBHOOK_TOKEN`; 200 para todo evento entendido ou ignorado, 401 token errado, 503 se não gravou |
| Bicicletas | CRUD `/admin/bikes[/:id]`; `{label}`, restore opcional. PATCH `/admin/bikes/:id` com `{unavailable:boolean}` + `If-Match` marca/libera a bike para reserva (`studio_bike_availability`) |
| Aulas | CRUD `/admin/sessions[/:id]`; `{title,instructorId,startsAt,endsAt,timezone,capacity,bikeMode,bikeIds,status?}`; PATCH parcial |
| Séries semanais | POST `/admin/session-series` com `Idempotency-Key`; somente criação materializada, finita e atômica; edição/cancelamento continuam por ocorrência em `/admin/sessions/:id`. Criar aula ou série: só Bento e Brenno (403 para o professor) |
| Reservas | GET/POST `/admin/reservations`; GET `/admin/reservations/:id`; POST `/admin/reservations/:id/cancel`; criação exige `{studentId,sessionId,bikeId?}` e chave; on-behalf exige política explícita |
| Presenças | GET `/admin/attendance?sessionId=...`; PUT/DELETE `/admin/reservations/:id/attendance` + versão da reserva; marcar `{status:present|absent}`, DELETE volta a unmarked |
| Políticas | GET/PATCH `/admin/settings`, PATCH `{policies:{...objeto completo...}}` + versão. Só Bento e Brenno (403 para o professor) |

GET de reservas administrativas aceita `studentId`, `sessionId`, `history`, paginação. GET de sessões administrativas aceita intervalo de datas. Campos opcionais nullable: phone, bio, contactEmail; demais campos não aceitam null. `contactEmail` é contato/pré-cadastro, **não altera identidade/e-mail de login**. PATCH de aluno vinculado sincroniza nome/telefone do perfil.

`POST /admin/session-series` exige `X-Expected-Actor`, `Idempotency-Key` (8–128 caracteres `[A-Za-z0-9_-]`) e corpo estrito `{title,instructorId,startDate:"YYYY-MM-DD",startTime:"HH:mm",endDate:"YYYY-MM-DD",endTime:"HH:mm",untilDate:"YYYY-MM-DD",timezone,capacity,bikeMode,bikeIds,status}`. `status` é obrigatório: `draft|published`. `untilDate` inclui a última data inicial semanal; `endDate` define o deslocamento em dias do fim da primeira aula, repetido para cada ocorrência. Máximo **52 ocorrências** por requisição. O início e o fim locais de *cada* ocorrência devem corresponder a um único instante no fuso IANA; horários inexistentes ou duplicados por DST retornam 422 `AMBIGUOUS_LOCAL_TIME` sem criar nenhuma aula. Fim anterior/igual ao início também é rejeitado. A resposta 200 contém `{id,occurrenceCount,firstStartsAt,lastStartsAt}`; `id` é a **primeira aula**, utilizável em `/admin/aulas/:id`. Os instantes são ISO com offset. A mesma chave e corpo canônico, por ator, retornam exatamente o resultado original; reutilização com corpo diferente dá 409 `IDEMPOTENCY_CONFLICT`. Timeout/503 não é sucesso: repetir **mesma chave e corpo** é seguro; chave nova é uma nova intenção e pode conflitar com as aulas já criadas. Não há endpoint de edição/cancelamento coletivo nem expansão futura automática.

**If-Match obrigatório** em PATCH/DELETE administrativo, convites, presença e PATCH `/me`, formato forte `"3"`; resposta de recurso contém `version` e header `ETag: "3"`. Falta = 428; versão antiga = 409. Não usar `*`, ETags fracos ou last-write-wins silencioso. Create não precisa de versão. Chaves idempotentes não são exigidas pelo CRUD administrativo; em resultado ambíguo de create, reconciliar a lista/auditoria antes de reenviar para não duplicar cadastros.

DELETE de aluno/instrutor/bike = arquivar, preservando IDs/histórico. DELETE de aula = cancelar aula e reservas confirmadas atomicamente. Arquivar aluno bloqueia acesso e revoga sessões, mas **não cancela reservas silenciosamente**. Desarquivar exige novo login (guards revogados não são reativados). Recurso de bike/instrutor referenciado em aula draft/published não pode ser arquivado; resolver dependências primeiro. Inventário referenciado por reserva histórica não é removível nesse modelo (FK preservada). Sessões cancelled/completed são terminais; não se republica o mesmo registro nem se altera histórico por PATCH.

## Pagamentos manuais, relatórios, info pública e LGPD (202612110001)

Contratos em `src/contracts/billing-extra.ts` (reexportado por `@/contracts`). Novas RPCs: `studio_payments_admin`, `studio_reports`, `studio_privacy` (authenticated) e `studio_public_info` (anon). Códigos de negócio novos passam pelo BFF só com o par exato (status, código): `PAYMENT_IN_USE`, `PAYMENT_NOT_PAID`, `STUDENT_INACTIVE`, `CANNOT_ANONYMIZE_SELF`, `CANNOT_ANONYMIZE_ADMIN` (todos 409); 503 `ANONYMIZE_AUTH_FAILED`.

`PaymentDTO` (e `AdminPaymentDTO`) ganhou `method: 'pix'|'cash'|'card'|'courtesy'|'other'`, `note` (≤200, visível também ao aluno no histórico dele), `voidedAt`, `voidReason`; `status` pode ser `voided`. Pagamento desfeito mantém `startsAt/expiresAt` (registro) mas deixa de valer: toda regra de plano/crédito lê só `paid`. `GET /admin/payments?status=voided` filtra desfeitos. Rótulos: `paymentMethodLabels`, `paymentStatusLabels`.

| Método/rota | Contrato |
|---|---|
| POST `/admin/payments` | `{studentId,planId,method,amountCents?,note?}` + `Idempotency-Key` + `X-Expected-Actor`. Cria pagamento **já pago** (`status='paid'`, mesma regra de início/validade do confirm: mensal pago antes estende; pacote começa agora). `amountCents` 0..10.000.000, padrão = preço vigente (promo incluída); `courtesy` grava sempre 0. Vale para aluno sem login (pré-cadastro) e para plano inativo; plano sem preço exige `amountCents`. Fecha (cancelled) pedido Pix pendente do **mesmo plano** do aluno. Mesma chave + mesma intenção = mesmo pagamento; intenção diferente = 409 `IDEMPOTENCY_CONFLICT`. Aluno arquivado = 409 `STUDENT_INACTIVE`; plano inexistente = 409 `PLAN_UNAVAILABLE`; aluno inexistente = 404. Retorna `ManualPaymentResultDTO` = `AdminPaymentDTO & {membership}` |
| POST `/admin/payments/:id/void` | `{reason}` (3..200) + `If-Match` (versão do pagamento) + `X-Expected-Actor`. Só `paid` (senão 409 `PAYMENT_NOT_PAID`). Pacote com crédito em reserva confirmada de aula **não encerrada** = 409 `PAYMENT_IN_USE` (cancelar a reserva antes). Mensal pode ser desfeito sempre (reservas já feitas ficam). Retorna `ManualPaymentResultDTO` com `status:'voided'` |
| GET `/admin/reports/month?month=YYYY-MM` | `MonthReportDTO` (mês em America/Sao_Paulo). `revenueCents`/`revenueByMethod`/`paymentsCount`/`courtesyCount`: pagamentos `paid` confirmados/lançados no mês (data = `decidedAt`; desfeitos não contam). `activeStudents`: alunos com reserva confirmada em aula do mês **ou** plano pago válido em algum momento do mês. `newStudents`: cadastros criados no mês. `classesHeld`: aulas `published/completed` do mês já encerradas. `reservationsConfirmed`: reservas confirmadas em aulas `published/completed` do mês (inclui as que ainda vão acontecer). `attendancePresent/Absent`: marcações nas aulas do mês. `occupancyPct`: média (1 casa) de confirmadas/capacidade nas aulas encerradas; 0 se nenhuma. `expiringNext7Days` (relativo a agora): planos pagos que vencem em até 7 dias de alunos ativos sem outro pagamento que dure mais; itens `{studentId,studentName,phone,planName,expiresAt,creditsLeft}` (`phone` é extra p/ botão WhatsApp; `creditsLeft` null em mensal). Relatórios (este e o de baixo): só Bento e Brenno, 403 para o professor |
| GET `/admin/reports/export?kind=payments|reservations&from=YYYY-MM-DD&to=YYYY-MM-DD` | **arquivo CSV** (`text/csv; charset=utf-8`, BOM UTF-8, separador `;`, CRLF, decimal com vírgula, `Content-Disposition: attachment; filename="studio-<kind>-<from>-<to>.csv"`, `no-store`). Período de no máximo 366 dias (inclusivo), datas locais de São Paulo. `payments`: `data;aluno;plano;forma;valor;status;referencia;observacao` (data = confirmação/lançamento ou criação se pendente; todos os status). `reservations`: `data_aula;hora;aula;aluno;bike;status;presenca` (aulas que começam no período). Texto começando com `= + - @` vira `'...` (anti-fórmula). Erros continuam JSON |
| GET `/public/info` | **público** (sem login, cookies ou Origin), `Cache-Control: public, max-age=60`. `{data: PublicInfoDTO, requestId}`: `studio` fixo (`whatsapp` só dígitos `5519998381528`, `instagram` sem @ `sprintclubholambra`), `policies` (null quando a regra não é restrita), `plans` ativos com preço (`priceCents` de tabela, `promoPriceCents` só se promo vigente), `nextClasses` publicadas dos próximos 7 dias com `available` (extra: `id`). Sem dados pessoais. 503 `no-store` se o banco falhar |
| POST `/admin/students/:id/anonymize` | `{confirm:'ANONIMIZAR'}` + `If-Match` (versão do aluno) + `X-Expected-Actor`. Banco primeiro (uma transação): nome "Aluno removido", e-mail de contato/telefone nulos, arquivado, perfil inativo, sessões revogadas, inscrições push apagadas, avisos pendentes encerrados, reservas de aulas **ainda não iniciadas** canceladas (liberam a vaga); pagamentos e reservas passadas mantidos. Depois o BFF altera cada conta Auth (`removido-<userId>@example.invalid`, senha aleatória, ban, metadados de nome/termos apagados). Falha no Auth = 503 `ANONYMIZE_AUTH_FAILED`; repetir a chamada termina o passo (o banco responde de novo mesmo com versão antiga). Recusa o próprio admin e contas admin. Retorna `{anonymized:true}` |

## Erros

```json
{"error":{"code":"SESSION_FULL","requestId":"uuid","operation":{"outcome":"rejected","error":{"code":"SESSION_FULL"}}}}
```

- 401: `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `EMAIL_NOT_CONFIRMED`, `RECOVERY_INVALID`, `CONFIRMATION_INVALID`.
- 403: `FORBIDDEN`, `ACCOUNT_DISABLED`, `CSRF_REJECTED`, convite não confirmado.
- 404: `NOT_FOUND` (inclui IDOR).
- 409: duplicidade/lotação/bike/política/janelas/dependências/transição/versão/idempotência. Exemplos: `POLICY_UNCONFIGURED`, `CAPACITY_BELOW_RESERVATIONS`, `BIKE_SCHEDULE_OVERLAP`, `SESSION_TERMINAL`.
- 422: `VALIDATION_ERROR` + `fieldErrors` para validação Zod; `INVALID_INPUT`/`INVALID_POLICY` na fronteira SQL. Não há SQL/stack na resposta.
- 428: `IF_MATCH_REQUIRED`; 413: body grande; 415: content-type incorreto; 429: `RATE_LIMITED` + Retry-After.
- 503: configuração ausente, falha técnica/transporte/provedor. `PASSWORD_UPDATE_FAILED_RESTART_RECOVERY` exige reiniciar a recuperação; não confirmar sucesso ao usuário.

Rotas não descritas não constituem contrato público; métodos/caminhos inválidos retornam 404/405. A API direta do Supabase tem o envelope de erro próprio do fornecedor, não o envelope BFF acima.
