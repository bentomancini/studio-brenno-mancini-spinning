# Banco, concorrência e recuperação

## Migrações rastreáveis

1. `202610300001_domain.sql`: owner NOLOGIN, schema privado, tabelas/FKs/índices/RLS/trigger de identidade/backfill apenas aluno.
2. `202610300002_queries_auth.sql`: guard de sessão, consultas/DTOs, ponte restrita de Auth.
3. `202610300003_commands.sql`: validação SQL, comandos autorizados, transações/idempotência e grants finais.
4. `202610300004`–`202611300002`: busca de catálogo, histórico de canceladas, séries semanais, planos/Pix, fuso validado uma vez, owner restrito (no-op no Supabase gerenciado) e segundo admin.
5. `202612100001_active_reservations_health_housekeeping.sql`:
   - **Reserva ativa** = confirmada, em aula `published` que ainda não terminou (`ends_at > now()`). Vale para `RESERVATION_LIMIT` e para `history=false`; `history=true` traz canceladas, aulas `cancelled/completed` **e aulas já encerradas** mesmo `published`.
   - **Janela de cancelamento só para o aluno**: `admin.cancel` (e qualquer cancelamento feito por admin) ignora `cancellation.minNoticeMinutes`; continuam valendo reserva existente, aula `published` e `adminOnBehalf`. O crédito volta como antes (o `credit_use` deixa de contar quando a reserva é cancelada).
   - DTOs: `SessionDTO.cancelUntil` (`startsAt - minNoticeMinutes` se `cancellation` restrita, senão `null`) e `ReservationDTO.bikeLabel`.
   - `public.studio_health()` (anon/authenticated, sem acesso a tabelas) para `GET /api/health`.
   - `app_private.housekeeping()` (retenção, ver abaixo), agendada às 06:15 UTC via `pg_cron` **somente se a extensão existir**; sem ela a migração emite NOTICE e segue.
   - Funções novas seguem o owner das demais (`studio_owner` quando existir, senão o role que migra). Reaplicável.
6. `202612100002_notifications.sql`:
   - `notification_outbox` (único por `kind`+`reservation_id`; estados por canal `pending|sent|skipped|failed`, `attempts`, `locked_until`, `last_error` curto sem PII) e `push_subscriptions` (endpoint único, chaves validadas, máx. 10 por usuário). `profiles.email_reminders` (padrão true).
   - `session_cancelled`: **trigger** `after update of status` em `reservations` (confirmed→cancelled com a aula já `cancelled`). Escolhido em vez de copiar `studio_command` (200+ linhas): cobre `admin.sessions.archive` e `admin.sessions.update status=cancelled`, roda na mesma transação do cascade e não duplica regra. Payload `charge`: `credit` (havia `credit_uses`; o crédito volta porque `credits_left` só conta reservas confirmadas), `period` (plano mensal cobria a aula) ou `none`. Cancelamento individual de reserva não gera aviso.
   - `class_reminder`: enfileirado pelo `claim` para reservas confirmadas de aulas `published` com início em até 2 h, criadas até 2h15 antes do início, aluno não arquivado. Lembretes de reserva/aula cancelada ou já iniciada são fechados como `stale` sem envio.
   - `studio_notifications_me(action, body, expected_actor)` (authenticated): `read`, `update`, `push.subscribe`, `push.unsubscribe`; mutações exigem `expected_actor`.
   - `studio_notifications_dispatch(action, body)` (**somente service_role**): `claim` (enfileira lembretes, fecha obsoletos, desiste após 5 tentativas/24 h, separa até 50 itens com `for update skip locked` + lease de 2 min, devolve destinatário/aula/bike/`cancelUntil`/devices) e `ack` (sent/skipped finais, failed volta para nova tentativa; remove endpoints 404/410 do próprio usuário).
   - Destinatário: e-mail da conta Auth ou, para aluno sem conta, `students.contact_email` (só e-mail). Push só para quem tem conta.
   - `housekeeping()` também apaga outbox com mais de 30 dias. `app_private.schedule_notifications()` (re)agenda o job de 5 min (ver SETUP.md).
7. `202612110002_waitlist_more_notifications.sql` (aplicar **depois** de `202612110001_payments_reports_privacy.sql`; sobre produção com fila e job ativos):
   - Outbox só é **ampliado**: `session_id`/`reservation_id` passam a aceitar null, colunas novas `payment_id` (FK `plan_payments`), `waitlist_id` (FK `waitlist`, `on delete cascade`) e `message_id` (FK `class_messages`), check de `kind` ampliado e `notification_outbox_shape_check` (cada kind exige suas referências). O `unique (kind, reservation_id)` original continua valendo para `session_cancelled`/`class_reminder` (os kinds novos deixam `reservation_id` null). Índices únicos parciais: `payment_confirmed` e `plan_expiring` 1 por pagamento; `waitlist_spot` 1 por entrada da lista **por transação** (`waitlist_id, created_at`); `class_message` 1 por recado e aluno. Itens pendentes e o job de 5 min não são tocados.
   - `claim` aceita `kinds` (os kinds que o dispatcher sabe escrever). **Sem `kinds`** (código anterior a esta migração) só entrega `session_cancelled`/`class_reminder`; assim migração e deploy podem ir em qualquer ordem sem que o dispatcher antigo quebre o lote com um kind desconhecido. Itens de kinds novos não reclamados em 24 h viram `failed` como qualquer item. O dispatcher novo também fecha como `skipped` (`message:invalid`) item que não consiga montar, sem travar o lote.
   - `payment_confirmed`: trigger `after insert or update of status` em `plan_payments` quando vira `paid` (confirmação pelo admin **ou** pagamento criado já pago, inclusive cortesia). Não depende da coluna `method`: o `claim` a lê via `to_jsonb(row)->>'method'` (null antes de 202612110001). Pagamento que deixou de estar pago (ex.: `voided`) antes do envio é fechado como `stale`. Transacional (ignora `email_reminders`).
   - `plan_expiring`: `app_private.enqueue_plan_expiring()`, chamado pelo `claim` **só entre 08:00 e 20:59 de São Paulo** (sem aviso de madrugada): pagamentos pagos com mais de 3 dias de duração que vencem em ≤ 3 dias, aluno ativo, **sem outro pagamento pago que vença depois**; 1 vez por pagamento. Respeita `email_reminders` (push continua). Fica `stale` se o plano for renovado/desfeito/vencer antes do envio.
   - Lista de espera: `app_private.waitlist(id, session_id, student_id, created_at, notified_at, left_at)`, único ativo por (aula, aluno). `public.studio_waitlist(action, session, expected_actor)` (authenticated): `join` (aula publicada, futura, **lotada**, aluno ativo sem reserva confirmada; idempotente → `{joined, position, size}`; erros `SESSION_NOT_FULL`, `SESSION_NOT_BOOKABLE`, `ALREADY_RESERVED`, `NOT_FOUND`), `leave` (idempotente) e `admin.list` (admin). Ordem de locks igual à reserva: aluno → aula.
   - Vaga aberta (`waitlist_spot`, transacional): trigger em `reservations` (confirmed→cancelled, por aluno ou admin) e em `class_sessions` (aumento de `capacity`) chama `app_private.waitlist_notify(aula, was_full)`: se a aula publicada e futura tem vaga, avisa **todos** da lista quando a aula estava lotada imediatamente antes (abertura nova; quem já foi avisado numa abertura anterior é avisado de novo) e, se já havia vaga, só quem nunca foi avisado; marca `notified_at`. Reserva confirmada tira o aluno da lista; aluno arquivado (inclusive pela anonimização, que arquiva) sai de todas as listas; aula `cancelled/completed` encerra a lista (o cascade de reservas roda com a aula já cancelada, então não sai aviso de vaga); o `claim` encerra listas de aulas já iniciadas. Aviso cuja vaga já foi ocupada (ou aluno saiu/aula mudou) antes do envio é fechado como `stale`.
   - `SessionDTO.waitlist = { joined, position, size }` (só aula publicada e futura; senão `{false, null, 0}`); `session_dto` redefinido a partir de 202612100001.
   - Recado para a turma: `app_private.class_messages(id, session_id, author_id, body 5..500, recipients, created_at)` e `public.studio_class_message(session, body, key, expected_actor)` (admin): `Idempotency-Key` em `idempotency_operations` (mesmas regras das reservas), aula publicada e não encerrada (`SESSION_NOT_BOOKABLE`), **máx. 5 por aula por dia local da aula** (`MESSAGE_LIMIT`, contado sob lock da aula), enfileira `class_message` para cada reserva confirmada de aluno ativo → `{queued}`. Recado de aula cancelada antes do envio vira `stale`.
   - `housekeeping()` também apaga linhas da lista de espera de aulas encerradas há mais de 30 dias (retorna `waitlist`). `class_messages` não são apagadas (sem dados de aluno).
   - Reaplicável; owner/grants como 202612100002 (tabelas novas passam a `studio_owner` quando ele existe).
8. `202612300002_class_moved_notice.sql`: `session_moved`, **trigger** `after update of starts_at` em `class_sessions` (publicada e futura), um por reserva confirmada, com o horário anterior em `payload.from`. Mudar de novo antes do envio mantém um só aviso, a partir do horário que a pessoa conhece; voltar a ele apaga o aviso. Quem foi avisado a menos de 2h15 do início não recebe também o `class_reminder`.
9. `202701010001_monthly_absences.sql`: falta sem cancelar no mensal. `app_private.monthly_absences(aluno)` numera, por mês da aula (São Paulo) e na ordem de `marked_at`, as reservas confirmadas com `attendance = absent`, sem `credit_uses`, cobertas pelo mensal e de aulas a partir de `billing_settings.absence_rule_since` (a hora em que a migração rodou). Nada é gravado sobre a pausa: a 3ª do mês dá `paused_until = marked_at + 7 dias` e zera a contagem (mais 3 no mês, mais 7 dias); falta em aula que começa antes de `paused_until` fica fora das duas contagens. Como tudo é recalculado, desmarcar uma das 3 últimas faltas já desfaz a pausa; desmarcar uma de antes de uma pausa antiga renumera as seguintes. `booking_reason` responde `ABSENCE_PAUSE` (aluno e professor, não os donos) para aula futura dentro da validade do mensal, antes de `SESSION_FULL`; `waitlist_notify` não chama quem está pausado; `membership_dto` ganha `pausedUntil`. Aviso `absence_notice`: **trigger** em `attendance`, um por reserva, que o `claim` só entrega depois do fim da aula e 10 minutos depois da marcação; desmarcar antes disso o apaga. Número, fim da pausa e se o mês já teve uma pausa (`afterPause`) são lidos no envio (`absence`).

Cada arquivo tem transação explícita. Migrações foram executadas contra um PostgreSQL nativo **descartável de teste**, não contra serviço remoto/produção. Não existe schema remoto inspecionado/configurado neste lote; a inspeção inicial encontrou somente README. Antes de migrar ambiente existente, inventariar schema/roles/Auth e verificar backup/diff com operador. Depois de aplicadas, correções são novas migrações, não edição retroativa. Role preexistente com privilégios perigosos bloqueia a instalação; reset local pode reutilizar owner seguro.

## Modelo e histórico

- `profiles` tem UUID estável de `auth.users`; role separada em `user_roles`, nunca metadata. `auth_revoked_before` invalida sessões antigas, inclusive ainda não registradas.
- `students` permite pré-cadastro sem Auth. `invited_user_id` é vínculo temporário da **identidade exata** retornada por Auth Admin; só vira `user_id` após confirmação de e-mail verificada no banco. Mesmo e-mail não faz merge automático.
- `instructors`, `bikes`, `class_sessions`, `session_bikes` definem recursos concretos. Sessões draft/published/cancelled/completed, início/fim finitos em timestamptz, fuso IANA validado, capacidade positiva, versão.
- `reservations`: confirmed/cancelled, FK estudante/sessão e FK composta bike no inventário da aula. UNIQUE parciais `(session_id,student_id)` e `(session_id,bike_id)` nas confirmadas. Histórico cancelado não é apagado.
- `attendance`: ausência de linha = unmarked; somente present/absent explícitos. Não deduzir falta de reserva cancelada ou relógio.
- `idempotency_operations`: PK ator/chave, intenção JSON canônica, resultado original applied/rejected e referência estável. Linha transacional intermediária nunca vira pending público.
- `session_guards`, `recovery_grants`, `rate_limits`: segurança, sem senhas/tokens persistidos pelo domínio. `audit_events`: trilha sem payload bruto de requests/e-mail/telefone/senhas/tokens; cancelamento de aula registra IDs afetados atomicamente. IDs de usuário/recurso são dados pessoais pseudônimos quando vinculáveis ao perfil e continuam protegidos no schema privado, sujeitos à política de retenção.

Índices cobrem agenda `(starts_at,id)`, instrutor/data, bikes por sessão/uso, histórico do estudante, reservas da sessão/status, guards por usuário, auditoria por recurso/data e limpeza de rate limit por janela. Limite/paginação de listas é aplicado no SQL, além do contrato HTTP.

## Superfície e permissões

RPCs principais no schema exposto `public`:

- `studio_session(action)`: register/check/revoke, ator obtido do JWT já validado pelo gateway.
- `studio_read(resource,id,query)`: projeções autorizadas por ator/objeto.
- `studio_command(action,id,body,key,version)`: todas as mutações de domínio.
- `studio_auth_bridge(action,body)`: **apenas service_role**, para rate limit, grants/reset/revogação/convites; não concede edição de papéis nem bypass de reservas.

Além delas: `studio_catalog_search`, `studio_cancelled_history`, `studio_create_session_series`, `studio_billing` (authenticated) e `studio_health()` (anon/authenticated, devolve só `{ok,at}`). As três primeiras são concedidas somente a `authenticated`, não service_role/anon/PUBLIC. `app_private` não está no PostgREST, sem USAGE/grants externos; RLS habilitado em todas as tabelas, sem políticas externas permissivas. Funções SECURITY DEFINER têm owner `studio_owner` sem login/superuser/bypassrls, search_path vazio e referências qualificadas. Owner tem somente projeções necessárias de `auth.users/auth.sessions`, REFERENCES para FK e execução dos helpers JWT, não Auth Admin SQL amplo. Nenhum endpoint de execução de SQL livre; parâmetros do SDK/PostgreSQL, sem interpolação de valores de cliente.

## Protocolo de concorrência

**READ COMMITTED obrigatório**. `studio_command` falha se a transação usa snapshot diferente, evitando contagem obsoleta sob REPEATABLE READ.

Reserva/cancelamento:

1. INSERT/lock da operação por ator/chave. Conflito espera a transação anterior; intenção diferente rejeita. Resultado já persistido retorna original + estado atual, sem reexecutar efeito.
2. Lock do estudante (também serializa limite opcional entre aulas).
3. `SELECT ... FOR UPDATE` na sessão.
4. **Em instrução SQL posterior ao lock**, ler estado/políticas e contar confirmadas; então validar bike/duplicidade/capacidade. Não combinar lock/contagem no mesmo CTE/snapshot anterior.
5. Mutação + auditoria + resultado de operação em uma transação. Falha técnica reverte tudo; rejeição de negócio é resultado persistido, sem efeito de reserva.

Edições de agenda/inventário usam primeiro um advisory lock transacional estável (serializa somente operações de schedule), depois sessões em ordem UUID. Redução de capacidade/cancelamento/inventário usa o mesmo lock da sessão das reservas. Arquivamento de aluno/edição de perfil mantém ordem estudante -> perfil. Não há chamadas externas/SMTP/espera do usuário dentro dessas transações. Reserva normal não usa service_role.

Ativação/primeiro login/link de convite também serializam por identidade com advisory lock próprio: logins simultâneos não criam dois alunos e convite não reatribui conta já vinculada. O arquivamento inclui a identidade convidada ainda sem ativação. A chamada externa de convite continua fora da transação; se ativação acontecer antes do vínculo, falha de reconciliação é explícita, não merge por e-mail.

Publicação/edição de aula valida sobreposição de bikes compartilhadas em intervalos `[início,fim)` e inventário suficiente. O advisory lock evita write skew entre duas publicações concorrentes em sessões diferentes. Remoção de inventário referenciado por histórico é rejeitada; não se perde a FK para permitir uma edição. Aulas terminais não reabrem o uso do mesmo registro. Datas não disparam regras comerciais automaticamente.

Adaptador BFF repete no máximo **três transações RPC inteiras** apenas para `40P01`/`40001`, com a mesma chave/corpo e pequeno jitter. Não repete automaticamente timeout/erro de transporte ambíguo; cliente consulta operação/reenvia mesma chave. PostgreSQL abortou integralmente antes do retry. Fixtures exercitam waiters reais via `pg_stat_activity`, não contagem/locks simulados em JavaScript ou WASM single-connection.

## Recuperação, retenção e reversão

- Backup pré-migração com acesso restrito + capacidade de restaurar **Auth e domínio consistentes**. Fazer restore ensaiado em banco isolado; usar PITR do provedor conforme plano contratado. Backup de domínio sozinho não restaura senhas/sessões do provedor.
- Falha em arquivo transacional: rollback desse arquivo; verificar tabela de migrações/role global antes de repetir. Migrações anteriores bem-sucedidas permanecem. Não prometer rollback mágico de dados após uso do sistema. Preferir forward-fix e restaurar backup somente com janela/impacto aprovados.
- Não há `down.sql` que destrói histórico. Arquivar/cancelar não equivale a anonimizar. Eliminação definitiva, retenção de PII/auditoria/idempotência e eventuais merges dependem de política de privacidade aprovada. FKs impedem hard delete de Auth com perfil/histórico; não usar Auth Admin delete como CRUD de aluno.
- Retenção (`app_private.housekeeping()`, diária via `pg_cron`; manual: `select app_private.housekeeping();` como `postgres`): remove `rate_limits` com `window_at` > 1 dia (janela máxima 86400 s), `recovery_grants` expirados há > 1 dia, `idempotency_operations` com > 90 dias (nada as referencia; depois disso a chave aparece como `not_observed` e um reenvio seria tratado como nova intenção) e `session_guards` com > 60 dias cuja sessão já não existe em `auth.sessions` e sem `recovery_grants` (sem sessão do provedor o guard não autentica nem pode ser re-registrado). **Nunca** apaga `audit_events`, reservas, pagamentos ou perfis. Retorna as contagens apagadas.
- Revogação global também usa barreira temporal para sessões antigas.
- Convite tem chamada externa antes do vínculo: envio pode acontecer e depois a escrita falhar/concorrer com ativação/edição. API retorna erro, nunca reatribui conta por e-mail nem sobrescreve aluno existente. Operador deve reconciliar Auth identity/registro com prova, histórico e audit trail antes de reenviar. Não existe garantia exactly-once de SMTP. Evitar reenviar cegamente em 503.
- Reset consome grant antes da chamada externa e revoga guards/barreira; falha exige nova recuperação. Não reativar grant consumido para esconder falha do provedor. Logout revoga domínio primeiro: se revogação do banco falha, não retorna sucesso nem apaga a prova necessária ao retry.

## Próximos gates

Homologar migrações contra **Supabase PostgreSQL 17/Auth reais** (fixture de teste usa 18.6), grants do owner no schema gerenciado, configuração JWT/PKCE, redirects/templates, SMTP e limites. Medir índices/latência/contenda com carga realista antes de produção. Política comercial, privacidade/retention, observabilidade e plano de restauração são decisões de operador/produto, não defaults inventados no código.

### 202612110003_only_pix_payments.sql
O Studio aceita somente **Pix** (e **cortesia**, plano liberado sem cobrança). A constraint `plan_payments_method_valid` passa a aceitar só `pix` e `courtesy`; o BFF também recusa outras formas (422). A migração aborta sem mudar nada se já existir pagamento com outra forma. Se a 202612110001 for reaplicada, reaplique a 0003 em seguida (a 0001 recria a constraint ampla).
