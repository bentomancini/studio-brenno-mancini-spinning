-- Salvar aula no PostgreSQL 17 (criar, editar, publicar, cancelar, série semanal
-- e marcar bike indisponível com aula futura).
--
-- A conferência de capacidade de 202612200001 roda no fim da transação (COMMIT).
-- Até o PostgreSQL 17 ela roda com o papel de quem chamou (authenticated), que não
-- enxerga app_private: "permission denied for schema app_private", e nada é salvo.
-- O PostgreSQL 18 mudou isso, por isso os testes (em 18) passavam.
-- SECURITY DEFINER faz a conferência rodar com o dono da função. Ela só lê a aula
-- que acabou de ser gravada, não recebe parâmetros e o search_path já é fixo.
--
-- Uma transação; seguro rodar de novo. Não altera nenhum dado.
begin;
alter function app_private.check_bookable_capacity() security definer;
revoke all on function app_private.check_bookable_capacity() from public, anon, authenticated, service_role;
commit;