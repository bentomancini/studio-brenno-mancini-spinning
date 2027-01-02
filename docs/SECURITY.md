# Segurança: controles e limites verificáveis

## Fronteiras e ameaças

Ativos: identidade/sessões, PII dos alunos, capacidade/inventário, histórico/presença, credencial Auth Admin e trilha de auditoria. Atores: anônimo, aluno, admin, operador de banco e provedor. Fronteiras: navegador -> BFF cookie-auth -> Auth/PostgREST primário -> PostgreSQL; Auth Admin isolado em fluxos de identidade. Não há arquivos, webhooks ou agente com ferramentas externas neste escopo.

**Pagamentos (Pix automático, Asaas).** Com o Asaas configurado, cada pedido tem um código Pix próprio, de um pagamento só, e o plano é liberado pelo webhook autenticado (`asaas-access-token`), uma vez por evento. O código copiado pode ser alterado por quem paga, então o banco compara o valor recebido com o do pedido: menor ou ausente não libera (`amount_mismatch`, auditoria `payment.asaas.review`). O desconto da primeira compra vale uma vez: guardar vários códigos com desconto e pagar todos libera só uma aula, os outros ficam para o admin conferir (`discount_used`). O retorno do navegador nunca libera nada. Estorno não desfaz o plano sozinho.

**Pagamentos (boleto e cartão, Mercado Pago; desligado por padrão).** O aluno paga na página do Mercado Pago (Checkout Pro) e digita os dados lá; o servidor manda só o plano, o valor e a referência `SBM…`, nada do aluno. O webhook exige a assinatura HMAC (`x-signature`, comparada em tempo constante) e, mesmo assinado, o aviso só diz **qual** pagamento mudou: situação, valor e pedido são lidos na API com a chave do Studio. Repetir um aviso não tem efeito (um registro por pagamento e situação). O valor é fixado na criação da página, que só a chave do Studio consegue criar. Conta de teste em produção é recusada ao abrir a página, para dinheiro de teste não liberar plano de verdade; conta real fora de produção também. Vendas que não vieram do site (ex.: maquininha) são ignoradas. A chave e a assinatura nunca vão para o log. O job de 5 minutos confere os pagamentos do último dia, então um aviso perdido não deixa quem pagou sem plano.

**Pagamentos (Pix manual, usado sem Asaas ou se ele falhar).** Neste modo o app não fala com banco/PSP: gera um BR Code estático com a chave Pix do Studio, o valor do pedido e uma referência única `SBM…` (`plan_payments.reference`). O plano só é liberado quando um admin confirma o pedido (`admin.payments.confirm`, com versão e auditoria). Neste modo não há confirmação automática, logo nada de pagamento "simulado" vira crédito sozinho. Riscos e controles: (1) o admin **deve conferir no extrato** valor exato **e** referência `SBM…` antes de confirmar — comprovante/print enviado pelo aluno não é prova; (2) Pix estático permite pagar valor diferente ou sem referência: nesses casos não confirmar e conciliar manualmente; (3) confirmar por engano libera aulas — não há estorno automático, a correção é operacional (registro em `audit_events`); (4) a chave Pix é configuração do admin (`admin.billing.update`) e alterá-la redireciona pagamentos futuros: tratar conta admin como crítica.

**Notificações.** O despacho usa a service role só na RPC `studio_notifications_dispatch` (revogada de anon/authenticated) e é acionado por `POST /api/cron/notifications` com Bearer ≥ 32 caracteres comparado em tempo constante (pg_cron lê URL e segredo do Supabase Vault a cada execução; o segredo não fica no texto do job). O servidor só faz requisições para a API da Brevo e para endpoints de serviços push de navegador (allowlist de hosts no zod, no SQL e de novo antes do envio), evitando SSRF por inscrição forjada. HTML de e-mail escapa nome/título; logs e respostas não contêm e-mail, nome ou endpoint (`last_error` guarda só códigos como `email:http-502`). Riscos aceitos: um usuário pode registrar o endpoint de outro aparelho que conheça (recebe o aparelho, não o atacante); entrega não é garantida (push/e-mail são best effort, até 5 tentativas em 24 h); a chave privada VAPID e a `BREVO_API_KEY` são segredos de servidor (vazamento permite enviar push/e-mail em nome do Studio — rotacionar).

**Endpoint público** `GET /api/health`: sem sessão, usa só a publishable key e a RPC `studio_health()` (sem acesso a tabelas); responde `{ok:true}` ou 503 `{ok:false}`, sem detalhes de erro, `no-store`.

Abusos considerados: cadastro com promoção, IDOR/leitura de outro aluno, alteração direta de capacidade/reserva via API Supabase, última vaga/bike sob disputa, replay/resultado de rede ambíguo, JWT antigo após logout, callback/redirect malicioso, login CSRF, reset sem prova, enumeração por conteúdo de recovery e abuso de credenciais/rate limit.

## Controles implementados

- Bibliotecas oficiais Supabase para senha, sessão, PKCE e OTP; sem criptografia/hash de senha/JWT artesanal. `jose.decodeJwt` é usado somente depois de `getUser` verificado, para extrair session_id; não é verificação de assinatura nem substitui o provedor.
- HttpOnly/SameSite cookies e Secure em produção. Duas namespaces separadas, nunca tokens em JSON/localStorage. Client por request, fetch no-store, rotas dinâmicas; validação de identidade no provedor + guard/regras no banco em toda chamada de domínio.
- RBAC/objetos no SQL, papéis não derivam de metadata. Conta arquivada bloqueada, sem endpoint de promoção. Domínio privado, grants mínimos, owner limitado e search_path fixo. SQL parametrizado e validação duplicada de invariantes na superfície RPC.
- Origin exata em todas as mutações do BFF, cross-site rejeitado; callbacks PKCE/prova OTP e destinos fixos. Confirmação de token hash exige POST explícito, não GET consumível por scanner de e-mail. Não há CORS wildcard.
- Recovery genérica por conteúdo/status para endereços inexistentes e existentes (erros técnicos reais continuam 503). Não se afirma tempo constante do provedor/SMTP. Rate limit persistido/IP + endereço com HMAC, provider/ingress devem ter limites próprios. HMAC não autentica usuário e não armazena e-mails/IPs em claro.
- Idempotência persistida, locks reais, constraints e auditoria atômicas; versão forte em updates evita lost update. Falha técnica não é sucesso falso; operação não observada não vira falha definitiva/pending inventado.
- Logs BFF de falha técnica têm somente requestId/code. Headers defensivos: nosniff, DENY/frame-ancestors, no-referrer, permissions-policy e HSTS em runtime otimizado. CSP mínima para runtime Next, com inline scripts/estilos necessários ao shell; **não é CSP nonce/strict-dynamic** nem proteção completa contra XSS futura. Sem HTML de usuário/terceiro renderizado; formulário de callback usa alfabeto estrito.
- Dependências fixadas/lock e lifecycle scripts negados por padrão. CI somente contents:read, sem secrets de produção, deploy ou migrações remotas. Não foram alteradas permissões/configurações pessoais do executor.

Tooling usa ESLint 10 com plugin Next e typescript-eslint compatíveis, sem forçar plugins React legados que ainda não declaram suporte ao ESLint 10. O shell React mínimo é typechecked; regras visuais/React adicionais são responsabilidade do lote frontend futuro. Em 2026-12-10, `npm audit fix` (sem `--force`) atualizou `cross-spawn` 7.1.2 e `minimatch` 11.0.12 (transitivas de tooling); `npm audit` e `npm audit --omit=dev` reportam 0 vulnerabilidades. Nunca aplicar `audit fix --force` sem revisar downgrades.

## Revogação: o que é e o que não é garantido

Logout grava tombstone da sessão antes de chamar o provedor, inclusive se ainda não havia registro. As três RPCs de domínio conferem guard, conta ativa, identidade e sessão Auth ainda existente/não expirada. JWT antigo da mesma sessão **não** readquire acesso via `register`, mesmo que sua assinatura ainda seja válida. Reset revoga todas as sessões conhecidas e registra barreira temporal para sessões antigas ainda não registradas, antes/depois da atualização externa.

Isso não torna JWT criptograficamente revogado em todos os produtos Supabase: Storage, Realtime, tabelas/RPCs extras ou futuras políticas fora deste domínio não estão cobertas por esse guard. Não criar superfícies paralelas permissivas. `signOut(local/global)` do provedor invalida refresh conforme comportamento do fornecedor; JWT já emitido pode continuar válido até expirar fora destas RPCs. Requests já autorizados/em andamento antes do logout podem finalizar; não se promete cancelamento retroativo de transações. Um novo login legítimo cria outra sessão.

## Limites/gates de homologação

1. Não há evidência de integração GoTrue/Supabase/SMTP real nesta execução sem Docker/provedor. Testes unitários de provider são contratos controlados; fixture Auth no banco não valida assinatura JWT. O gateway/provedor real deve validar expiração/assinatura e gerir sessões conforme contrato; `npm run test:provider` é gate explícito, não fake verde.
2. MFA admin é recomendado e precisa de fluxo oficial de enrollment/challenge/step-up a implementar/homologar; não há afirmação de MFA obrigatório ou proteção AAL2 neste lote. Confirmação de e-mail é configurável no provedor; configuração local sugere habilitada.
3. Template de convite e delivery precisam ser configurados. Vínculo não é por e-mail. Falha/race entre convite externo e link local exige reconciliação de operador, sem merge silencioso.
4. Não há anonimização definitiva/retention aprovada, backup automatizado, monitoramento externo ou alertas de produção configurados. Aprovar políticas, proprietários e restore drill antes de lançamento.
5. Configurar ingress para remover headers falsificados e omitir query de callbacks, Cookie/Authorization, senha/token/PII dos logs/APM. Ajustar timeouts/limites e executar threat review das telas futuras. HTTP de dev não é aceito como configuração de produção.
6. Nenhuma leitura pública de agenda/instrutor foi aprovada/implementada. Uma projeção pública futura exige contrato/flag explícita, dados mínimos e novo review de permissões.
7. PWA futura deve excluir `/api`, `/aluno`, `/admin`, `/auth`, cookies e respostas privadas de precache/runtime cache. Sem service worker/offline mutation hoje; não adicionar Background Sync a reservas. Repetição/reconciliação é online com chave estável.

## Resposta a incidente / recuperação

Revogar sessão/conta comprometida usando guard/procedimento de operador, girar credenciais do ambiente se necessário, preservar audit trail e requestIds sem coletar dados excessivos. Service-role comprometida tem poder no Auth do provedor: girar chave no projeto, revisar convites/grants, logs e configuração; não resolver expondo uma chave nova no frontend. Restauração envolve Auth + domínio, conforme DATABASE.md. A política de eliminação de dados deve ser definida com responsáveis legais/privacidade; esta documentação não certifica conformidade.

## Aulas divididas (29/12/2026)

- Só quem comprou o pacote envia aulas e pega de volta, com a própria conta; quem recebeu não pode enviar adiante. Tudo é conferido no banco (`studio_credits`), que registra cada movimento em `audit_events`.
- Uma aula nunca vale duas vezes: enviar, pegar de volta e reservar travam o cadastro de quem age, e a reserva confere o saldo de novo depois de gravar o uso. Se as aulas voltaram para o dono naquele instante, a reserva é recusada.
- A resposta diz se um e-mail tem conta. Por isso só funciona para quem tem um pacote de 20 pago e no prazo, com limite de 6 tentativas por minuto por conta e 30 por endereço de internet.
- O aviso para quem recebe mostra quem enviou e quantas aulas, sem saldo nem nome do pacote, e sai no máximo 10 vezes por pacote em 24 horas. o primeiro nome e a inicial do sobrenome (`short_name`), e isso está na Política de Privacidade.
- Testes: `tests/integration/shared-classes.test.ts`, `tests/unit/shared-classes-routes.test.ts`, `tests/browser/full-shared.spec.ts` e `full-shared-more.spec.ts`.

## Quem vê dinheiro (29/12/2026)

- **Bento e Brenno** veem tudo. **Professor** é admin de aulas, reservas, presenças, alunos e bikes, sem pagamentos, planos, preços, Pix, parcelas, situação do plano dos alunos e receita.
- A regra que vale é a do banco: `app_private.finance_actor()` em `studio_billing` (ações `admin.*`), `studio_payments_admin`, `studio_payment_reviews`, `studio_asaas_settings` (mudar) e `studio_reports` (exportar pagamentos). O relatório do mês sai sem os campos de dinheiro. O servidor recusa as mesmas rotas (403) e as telas nem fazem o pedido.
- É uma lista de quem **pode** ver: um admin novo começa sem ver dinheiro.
- O e-mail do professor não fica no repositório, que é público: só o sha256 do e-mail em minúsculas, em `app_private.staff_admins` e em `src/lib/server/admins.ts` (as duas listas precisam ser iguais; há teste). A conta vem do cadastro normal, com confirmação de e-mail.
- Para tirar o acesso na hora: `delete from app_private.staff_admins where email_hash = '…';`. A conta perde o painel no pedido seguinte.
- **Políticas e Relatórios** também são só de Bento e Brenno: fora do menu do professor, página bloqueada e 403 em `/admin/settings` e `/admin/reports/*`. Aqui quem recusa é o servidor do site; a regra do banco continua sendo a de dinheiro.
- O professor só tem o painel: não aparece "Ver como aluno" e qualquer endereço de `/aluno` leva para `/admin` (`pageIdentity`). Bento e Brenno continuam com as duas áreas.
- **Criar aula** (uma ou série semanal) também é só de Bento e Brenno: sem os botões, página `/admin/aulas/nova` bloqueada e 403 em POST `/admin/sessions` e `/admin/session-series`. O professor continua editando e cancelando as aulas que existem.
- **Professores** (cadastro) também é só de Bento e Brenno: fora do menu do professor, página `/admin/instrutores` bloqueada e 403 para criar, editar ou arquivar em `/admin/instructors`. O GET continua, para ele escolher quem dá a aula ao editar.
- O professor só reserva para aluno com plano válido ou aulas restantes (`202612300001_teacher_needs_plan.sql`, regra do banco: `PLAN_REQUIRED`), sem ver qual é o plano. Bento e Brenno reservam para qualquer aluno.
- **Confirmar a conta à mão** (`/admin/pending-accounts`) é só de Bento e Brenno. A confirmação do e-mail nunca deve ser desligada no Supabase: o painel é dado pelo e-mail (`admins.ts`, `staff_admins`), e sem ela qualquer um se cadastraria com o e-mail de um professor ainda sem conta. Se a conta parada tem um desses e-mails, a tela avisa antes. Cada confirmação deixa `ACCOUNT_CONFIRMED_BY_OWNER` no log, com o id de quem fez e da conta, sem e-mail nem nome.
- E-mails de conta que o provedor recusa enviar (limite por hora, SMTP) deixam `AUTH_EMAIL_REFUSED` no log, com a ação e o código do provedor. Em reenviar e recuperar senha, a pessoa continua lendo a resposta genérica, para não revelar quem tem conta.
- Testes: `tests/integration/teacher-admin.test.ts` e `tests/browser/full-teacher.spec.ts`.
