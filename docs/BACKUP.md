# Backup do banco

## Como funciona
- **Quando:** todo dia às 03:00 (Brasília), pelo GitHub Actions (`.github/workflows/backup.yml`). Também dá para rodar na hora: GitHub → Actions → "Backup diário do banco" → *Run workflow*.
- **O quê:** `pg_dump` (formato custom, PostgreSQL 17) dos schemas `app_private` (dados do Studio), `auth` (logins, inclusive hash das senhas) e `public` (funções da API).
- **Verificação:** antes de guardar, o próprio job restaura o dump num Postgres 17 descartável e compara a contagem das tabelas principais com a produção. Se não conferir, o job falha.
- **Proteção:** o arquivo é criptografado com [age](https://age-encryption.org) usando a chave **pública** que está no workflow. Só quem tem a **chave privada** consegue abrir. O repositório é público: o arquivo sem a chave não serve para nada, e os logs mostram apenas números (tamanho, SHA-256, contagens).
- **Guarda:** artefato do GitHub Actions por **90 dias** (um por dia).
- **Alerta:** se o job falhar, o GitHub envia e-mail para o dono do repositório.
- **Conexão:** segredo `SUPABASE_DB_URL` do repositório (Session pooler do Supabase, porta 5432, `sslmode=require`). Se a senha do banco mudar, atualize o segredo: `gh secret set SUPABASE_DB_URL -R bentomancini/studio-brenno-mancini-spinning`.

> Atenção: o GitHub desativa agendamentos de repositórios públicos sem nenhuma atividade (commit) por 60 dias e avisa por e-mail antes. Se isso acontecer, reative em Actions → "Backup diário do banco" → *Enable workflow*.

## A chave privada
Arquivo `CHAVE-PRIVADA-BACKUP-studio.txt` (criado em 11/12/2026, guardado em `Documentos\backups` do computador do dono). **Guarde uma cópia fora do computador** (gerenciador de senhas, Google Drive pessoal ou pen drive). Sem ela os backups não abrem. Nunca coloque no GitHub.

## Restaurar
1. Baixe o backup: GitHub → Actions → execução do dia → *Artifacts* → `studio-db-AAAA-MM-DDTHHMMZ` (vem um `.zip` com o `.dump.age`). Ou: `gh run download <run-id> -R bentomancini/studio-brenno-mancini-spinning`.
2. Descriptografe (instale o age: `winget install FiloSottile.age`):
   ```
   age --decrypt --identity CHAVE-PRIVADA-BACKUP-studio.txt --output studio.dump studio-db-....dump.age
   ```
3. Escolha o destino:
   - **Projeto Supabase novo (recuperação total):** crie o projeto (região São Paulo), aplique as migrações de `supabase/migrations` em ordem (como em `docs/SETUP.md`) e carregue **só os dados**:
     ```
     PGOPTIONS="-c session_replication_role=replica" pg_restore --data-only --no-owner --no-privileges \
       --schema=app_private --schema=auth --dbname="<URL do novo projeto>" studio.dump
     ```
     Depois: configure Auth/SMTP/templates, troque `SUPABASE_URL` e chaves na Vercel, recrie os segredos do Vault e o agendamento das notificações (`docs/SETUP.md`). Os alunos mantêm as senhas; só precisam entrar de novo.
   - **Recuperar uma tabela/linha apagada por engano:** restaure num Postgres local descartável (`pg_restore --no-owner --no-privileges -d <local> studio.dump`), consulte o que precisa e copie só aquilo para produção.
4. Teste de restauração manual sugerido a cada 3 meses (o job já faz um automático todo dia).
