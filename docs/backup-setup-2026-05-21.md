# Database backup setup — 2026-05-21 (P0-7 / P1-V5)

> The Claude session delivers a production-grade cron-friendly backup
> script at `database/backup-cron.sh`. This document walks you through
> installing it on the prod host. The actual `crontab -e` step is for
> you to run.

## What the script does

`database/backup-cron.sh` is `set -euo pipefail` and quiet-by-default:

1. `pg_dump --clean --if-exists --no-owner` of the InfraSafe DB, **with
   grants** (Q-30: the runtime role's rights are part of the schema), piped
   through `gzip -9` → `infrasafe_<ts>.sql.gz`.
2. `pg_dumpall --globals-only` next to it (roles, attributes, passwords) →
   `infrasafe-globals_<ts>.sql.gz`.
3. Sanity-check: a file without pg_dump's own completion marker (empty,
   truncated, failed run) is deleted and the script exits 2 — never a
   "successful" empty dump.
4. (optional) Off-host upload of both files via `aws s3 cp` or `scp` — pick one.
5. Retention sweep: deletes local dumps older than `RETENTION_DAYS`
   (default 30).

With `POSTGRES_CONTAINER` set (hosts without a native `pg_dump`) the dump runs
inside that container over its local socket as the container's bootstrap
superuser (`POSTGRES_USER`, the schema owner): no password is used, and
`DB_USER` / `PGPASSWORD` are not needed. Without it the script connects over
TCP with `DB_HOST`/`DB_PORT`/`DB_USER`/`PGPASSWORD`, and `DB_USER` must be a
superuser (`pg_dumpall` reads role passwords).

Exit codes are distinct so a wrapper / monitor can tell a
configuration error from a dump failure from an upload failure. See
the header of the script for the full table.

## Pre-flight on the prod host

```bash
ssh infrasafe@95.46.96.105 -p 32323
cd ~/infrasafe

# Pull the new script in (after you merge the fix/p0-7-backup-cron PR)
git pull --ff-only origin main

ls -la database/backup-cron.sh   # → executable, 644 or 755

# Stage the dest dir (root-owned by default; cron will run as a user)
sudo mkdir -p /var/backups/infrasafe
sudo chown infrasafe:infrasafe /var/backups/infrasafe
sudo chmod 700 /var/backups/infrasafe
```

If your prod host **does not** have `pg_dump` installed natively,
the script can pipe via `docker exec` — set `POSTGRES_CONTAINER` (see
section below).

## Environment

Create `/home/infrasafe/.backup-env` (mode 600, owner infrasafe):

```bash
DB_HOST=postgres                       # docker DNS name within compose
DB_PORT=5432
DB_NAME=infrasafe
DB_USER=infrasafe_app
PGPASSWORD=<the prod DB password>      # the SAME value as in .env.prod

BACKUP_LOCAL_DIR=/var/backups/infrasafe
RETENTION_DAYS=30

# Pick ONE off-host destination:
S3_BUCKET=s3://your-bucket/infrasafe   # leave empty if using scp
# SCP_TARGET=backup@offhost:/var/backups/infrasafe

# Uncomment ONLY if pg_dump is not installed on the host:
# POSTGRES_CONTAINER=infrasafe-postgres-1
```

> **Do NOT** commit this file. Its mode-600 is your only protection.

## Manual smoke test

```bash
sudo -u infrasafe bash -c 'set -a; . /home/infrasafe/.backup-env; set +a; /home/infrasafe/infrasafe/database/backup-cron.sh'
```

Expected output (stderr) — looks like:

```
2026-05-21T08:30:00+00:00 backup-cron[12345]: Starting pg_dump → /var/backups/infrasafe/infrasafe_20260521T083000Z.sql.gz
2026-05-21T08:30:04+00:00 backup-cron[12345]: Local dump finalized: 3.2M
2026-05-21T08:30:04+00:00 backup-cron[12345]: Uploading to s3://your-bucket/infrasafe
2026-05-21T08:30:06+00:00 backup-cron[12345]: S3 upload OK
2026-05-21T08:30:06+00:00 backup-cron[12345]: Pruning local backups older than 30 days
2026-05-21T08:30:06+00:00 backup-cron[12345]: Backup complete
```

Verify the dump round-trips: see «Восстановление из бэкапа» below — on a
throwaway stack, never on the live database.

## Install the cron entry

As user `infrasafe`:

```bash
crontab -e
```

Add — daily 03:15 UTC, mail any output to ops:

```cron
MAILTO=ops@infrasafe.local
15 3 * * *  set -a; . /home/infrasafe/.backup-env; set +a; /home/infrasafe/infrasafe/database/backup-cron.sh
```

(Adjust the time and MAILTO to your ops contact.)

Verify:

```bash
crontab -l           # see the entry
sudo systemctl status cron   # confirm cron is running on the host
```

## Alternative — systemd timer

If you prefer systemd:

`/etc/systemd/system/infrasafe-backup.service`:
```ini
[Unit]
Description=InfraSafe DB backup
After=docker.service

[Service]
Type=oneshot
User=infrasafe
EnvironmentFile=/home/infrasafe/.backup-env
ExecStart=/home/infrasafe/infrasafe/database/backup-cron.sh
```

`/etc/systemd/system/infrasafe-backup.timer`:
```ini
[Unit]
Description=InfraSafe DB backup — daily

[Timer]
OnCalendar=daily
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now infrasafe-backup.timer
systemctl list-timers infrasafe-backup.timer
```

`OnFailure=` can be wired to a notifier service if you want pager alerts.

## Файлы бэкапа — секреты

Оба файла каждого прогона — **секреты** и обращаться с ними надо как с паролями:

- `infrasafe_<ts>.sql.gz` — вся база: bcrypt-хэши паролей пользователей,
  TOTP-секреты 2FA, токены (refresh, blacklist), данные интеграции;
- `infrasafe-globals_<ts>.sql.gz` — роли PostgreSQL с их верификаторами паролей
  (SCRAM): по ним возможен офлайн-подбор пароля роли.

Локально скрипт пишет их с режимом 600 в каталог 700. **За пределы хоста — только
зашифрованными:**

- S3 — шифрование по умолчанию на бакете ключом KMS (SSE-KMS), тогда
  `aws s3 cp` из скрипта кладёт объекты уже зашифрованными:
  `aws s3api put-bucket-encryption --bucket <bucket> --server-side-encryption-configuration
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"aws:kms","KMSMasterKeyID":"<key-arn>"}}]}'`;
  доступ к ключу — только у роли, которая восстанавливает;
- scp — скрипт отправляет файлы как есть, поэтому `SCP_TARGET` годится только
  для файлов, зашифрованных ДО отправки: оставьте `SCP_TARGET` пустым и
  отправляйте отдельным шагом после бэкапа, предварительно зашифровав
  (`age -r <публичный ключ получателя> -o <файл>.age <файл>` или
  `gpg --encrypt --recipient <ключ>`); закрытый ключ на прод-хосте не хранится.

## Off-host destination — S3 setup

If you don't already have an S3 bucket for this purpose:

```bash
aws s3 mb s3://infrasafe-backups --region <your-region>
aws s3api put-bucket-versioning \
    --bucket infrasafe-backups \
    --versioning-configuration Status=Enabled
aws s3api put-bucket-lifecycle-configuration \
    --bucket infrasafe-backups \
    --lifecycle-configuration file://lifecycle.json
```

`lifecycle.json` for 90-day off-host retention:
```json
{
  "Rules": [{
    "ID": "expire-old-backups",
    "Status": "Enabled",
    "Filter": { "Prefix": "" },
    "Expiration": { "Days": 90 }
  }]
}
```

Create a least-privilege IAM user with only
`s3:PutObject` + `s3:GetObject` + `s3:ListBucket` on this one bucket.
Put its keys in `~/.aws/credentials` for user `infrasafe`.

## Off-host destination — scp setup

If you don't have AWS:

1. Spin up any second host (different cloud, different rack, even a
   home NAS — anything that fails *independently* of prod).
2. On that host, create user `backup` with home `/var/backups/infrasafe`.
3. On prod, generate an ssh key with no passphrase:
   `sudo -u infrasafe ssh-keygen -t ed25519 -f /home/infrasafe/.ssh/backup_id -N ''`
4. Copy `backup_id.pub` to the off-host's `~backup/.ssh/authorized_keys`.
5. Lock that authorized_keys entry to the backup-only command:
   `command="rsync --server -e.iLsfxC . /var/backups/infrasafe/",no-pty,no-X11-forwarding,no-agent-forwarding ssh-ed25519 …`
   (use `rrsync` from the rsync package for an even tighter sandbox)

Then set `SCP_TARGET=backup@offhost.example.com:/var/backups/infrasafe`
in `.backup-env`, and the script will rsync the dump over.

## Acceptance check (P0-7)

After install, leave it running for 24 hours, then verify:

- [ ] At least one dump file is on the off-host destination
  (`aws s3 ls s3://infrasafe-backups/` or `ssh backup-host 'ls -la /var/backups/infrasafe'`)
- [ ] `crontab -l` shows the entry (or `systemctl list-timers`
  shows the active timer)
- [ ] A test dump restores successfully into a throwaway DB
- [ ] Retention simulation: `find /var/backups/infrasafe -name 'infrasafe_*.sql.gz' -mtime +30 -print` shows what *would* be deleted (use `-print` to dry-run before letting the script's `-delete` run).

Once all four are green, mark P0-7 as DONE in the backlog.

## Восстановление из бэкапа

> ⚠️ **НИКОГДА не на живой площадке.** Шаг 2 удаляет базу `infrasafe` целиком.
> Восстанавливать только в чистый контейнер на ПУСТОМ томе — отдельный
> compose-проект (`-p <своё имя>`) или отдельная машина. Защиту от ошибки
> цели даёт проверка в начале шага 2 — не пропускайте её.

Процедура проверена репетицией на одноразовом стеке; её же целиком гоняет CI —
`tests/migrate/fresh-bootstrap-check.sh` (чистый bootstrap → данные → бэкап этим
скриптом → восстановление во вторую чистую базу → сверка схемы, построчного
содержимого и `migrate status`). Нужны оба файла одного прогона:
`infrasafe_<ts>.sql.gz` и `infrasafe-globals_<ts>.sql.gz`.

1. **Чистая база** тем же compose, что у площадки (`-f docker-compose.unified.yml`
   плюс её оверлей), на пустом томе и на коммите, с которого снят бэкап (или
   более новом — тогда шаг 4 донесёт миграции). initdb создаст схему из
   `database/init` и роли:
   ```bash
   CF="-f docker-compose.unified.yml"        # + оверлей площадки, если есть
   docker compose $CF up -d --wait postgres
   C=$(docker compose $CF ps -q postgres)
   ```
2. **Заменить базу содержимым бэкапа** (схема и данные целиком из дампа).
   Сначала — убедиться, что цель та самая чистая база: свежий bootstrap не
   содержит ни одного пользователя, живая площадка — содержит.
   ```bash
   docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{.Name}}' "$C"   # ваш проект?
   n=$(docker exec "$C" psql -X -tA -U infrasafe_app -d infrasafe -c 'SELECT count(*) FROM users')
   [ "$n" = 0 ] || { echo "в целевой базе $n пользователей — это НЕ чистая база, СТОП"; exit 1; }

   docker exec -i "$C" psql -X -U infrasafe_app -d postgres -v ON_ERROR_STOP=1 \
     -c 'DROP DATABASE infrasafe WITH (FORCE)' -c 'CREATE DATABASE infrasafe'
   gzip -dc infrasafe-globals_<ts>.sql.gz \
     | docker exec -i "$C" psql -X -q -U infrasafe_app -d postgres >/dev/null 2>globals.err
   if grep ERROR globals.err | grep -v 'already exists'; then echo "СТОП: ошибки ролей выше"; exit 1; fi
   gzip -dc infrasafe_<ts>.sql.gz | docker exec -i "$C" psql -X -q -U infrasafe_app -d infrasafe -v ON_ERROR_STOP=1
   ```
   На ролях ошибки `role "…" already exists` ожидаемы (их отсекает `grep -v`) —
   роли уже создал initdb; следующие за ними `ALTER ROLE` применяют атрибуты и
   **пароли из бэкапа**. Любая другая ошибка ролей — стоп. Значит, `POSTGRES_PASSWORD` в `.env.db` и `DB_PASSWORD` приложения
   должны быть прежними — либо задайте новые `ALTER ROLE … PASSWORD`. Дамп
   восстанавливается с `ON_ERROR_STOP=1`: любая ошибка в нём — стоп, а не
   полувосстановленная база.
3. **Сверка схемы** с эталоном коммита:
   ```bash
   scripts/schema-fingerprint.sh "$C" | diff database/schema-reference.txt -
   ```
   Пустой diff — схема совпадает. База, когда-то поднятая из удалённого
   `database.sql`, покажет свои legacy-объекты — это её прошлое, а не дефект
   восстановления.
4. **Миграции**: `scripts/migrate.sh status` с переменными площадки
   (`MIGRATE_COMPOSE_FILE`, `MIGRATE_PG_USER=infrasafe_app`,
   `MIGRATE_TARGET_COMMIT`) — 0 значит, что `schema_migrations` из бэкапа
   совпадает с коммитом; если бэкап старше — `scripts/migrate.sh up`.
5. Запустить приложение и проверить `/health`.

## Notes for the next iteration

- This is daily backup, not PITR. WAL archiving (`archive_mode=on` +
  `archive_command`) is still backlog ([P0-7] paragraph 2) — schedule
  separately when RPO < 24h becomes a real requirement.
- The script does NOT clean up the *remote* S3 / scp store — only
  local. If you want bounded remote retention, use the S3 lifecycle
  policy above or write a similar `find -mtime +90 -delete` on the
  scp host's cron.
