#!/usr/bin/env bash
#
# fresh-bootstrap-check.sh — N-02 / Q-30: чистый bootstrap боевого compose,
# эталон схемы и репетиция восстановления из бэкапа.
#
#   1. Поднимает сервис postgres из docker-compose.unified.yml на пустом томе
#      (тот же образ и те же init-файлы, что на площадке), `scripts/migrate.sh up`.
#   2. Сверяет отпечаток схемы (scripts/schema-fingerprint.sh) с эталоном
#      database/schema-reference.txt. Любая разница — провал: новая миграция
#      обязана обновить эталон (`--update`, см. ниже).
#   2b. R-24: ни одна SECURITY DEFINER функция public не исполняема PUBLIC, у
#      каждой закреплён search_path. R-26: повтор 049/050 на чистой базе ничего
#      не меняет; клон с наложенным legacy-snapshot-fixture.sql после 050
#      совпадает с эталоном, строки logs целы, аналитические функции пишут лог.
#   3. Заливает данные и снимает бэкап штатным database/backup-cron.sh, а затем
#      ручной обёрткой backup-database.sh; проверяет, что отказ — это ненулевой
#      код и ни одного файла, а не пустой дамп.
#   4. Поднимает ВТОРУЮ чистую базу, восстанавливает в неё бэкап (роли + дамп)
#      и сравнивает отпечаток схемы, построчное содержимое таблиц и `migrate status`.
#
# Запуск:  bash tests/migrate/fresh-bootstrap-check.sh            # проверка (CI)
#          bash tests/migrate/fresh-bootstrap-check.sh --update   # переснять эталон
# Эталон снимается с миграций КОММИТА HEAD (раннер читает git, не рабочее
# дерево) — закоммитьте миграцию, потом `--update`.
#
# Проекты compose одноразовые и уникальные (-p), том удаляется в конце.
# Нужны docker (compose v2), node, git и GNU-утилиты, которыми пользуется
# database/backup-cron.sh: flock (util-linux) и GNU date. На CI (ubuntu) они
# есть; на macOS — поставить util-linux/coreutils или гонять в Linux-контейнере.

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

REF="database/schema-reference.txt"
MODE="${1:-check}"
FILES="docker-compose.unified.yml tests/migrate/docker-compose.fresh-bootstrap.yml"
TAG="fbc-$$-${RANDOM}"
PA="$TAG-a"; PB="$TAG-b"
WORK="$(mktemp -d)"
TARGET="$(git rev-parse HEAD)"

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; NC='\033[0m'
PASS=0; FAIL=0
pass() { echo -e "${GREEN}  ✓ $*${NC}"; PASS=$((PASS + 1)); }
fail() { echo -e "${RED}  ✗ $*${NC}"; FAIL=$((FAIL + 1)); }
info() { echo -e "${YELLOW}» $*${NC}"; }

dc() { local p="$1"; shift; COMPOSE_PROJECT_NAME="$p" docker compose -f docker-compose.unified.yml -f tests/migrate/docker-compose.fresh-bootstrap.yml "$@"; }

cleanup() {
    local rc=$?
    trap - EXIT
    info "teardown"
    dc "$PA" down -v --remove-orphans >/dev/null 2>&1 || true
    dc "$PB" down -v --remove-orphans >/dev/null 2>&1 || true
    [ -n "${FBC_KEEP_WORK:-}" ] && echo "work dir kept: $WORK" || rm -rf "${WORK:?}"
    if [ "$rc" -eq 0 ] && [ "$FAIL" -eq 0 ]; then
        echo -e "${GREEN}FRESH-BOOTSTRAP CHECK PASSED ($PASS assertions)${NC}"
    else
        echo -e "${RED}FRESH-BOOTSTRAP CHECK FAILED (pass=$PASS fail=$FAIL rc=$rc)${NC}"
        [ "$rc" -eq 0 ] && exit 1
    fi
    exit "$rc"
}
trap cleanup EXIT

# bootstrap <project> — fresh volume + init (unified's own mounts) + migrate up; echoes container id.
bootstrap() {
    dc "$1" up -d --wait postgres >&2
    COMPOSE_PROJECT_NAME="$1" MIGRATE_COMPOSE_FILE="$FILES" MIGRATE_PG_USER=infrasafe_app \
        MIGRATE_TARGET_COMMIT="$TARGET" bash scripts/migrate.sh up >&2
    dc "$1" ps -q postgres
}
psql_in() { local c="$1" db="$2"; shift 2; docker exec -i "$c" psql -X -q -U infrasafe_app -d "$db" "$@"; }

# Построчное содержимое каждой таблицы public (число строк + md5), как в
# scripts/pg-image-upgrade.sh: порядок строк — COLLATE "C", от glibc не зависит.
data_snapshot() {
    psql_in "$1" infrasafe -tA -v ON_ERROR_STOP=1 <<'SQL'
DO $$ DECLARE r record; n bigint; h text; BEGIN
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
           WHERE ns.nspname = 'public' AND c.relkind IN ('r','m')
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
           ORDER BY c.relname COLLATE "C" LOOP
    EXECUTE format('SELECT count(*), coalesce(md5(string_agg(t::text, %L ORDER BY t::text COLLATE "C")), %L) FROM public.%I t', '|', '-', r.relname)
      INTO n, h;
    RAISE NOTICE 'TABLE %	%	%', r.relname, n, h;
  END LOOP; END $$;
SQL
}
snapshot_lines() { data_snapshot "$1" 2>&1 | sed -n 's/^NOTICE:  TABLE //p'; }

# ===========================================================================
info "1) fresh bootstrap A: unified initdb + migrate up (target $(git rev-parse --short HEAD))"
CA="$(bootstrap "$PA")"
[ -n "$CA" ] && pass "postgres A up, migrations applied" || { fail "postgres A not up"; exit 1; }
bash scripts/schema-fingerprint.sh "$CA" > "$WORK/a.txt"

if [ "$MODE" = "--update" ]; then
    cp "$WORK/a.txt" "$REF"
    pass "reference rewritten: $REF ($(wc -l < "$REF") lines) — review and commit"
    exit 0
fi
[ "$MODE" = "check" ] || { fail "unknown mode '$MODE' (want: no argument or --update)"; exit 1; }

info "2) fingerprint of the fresh database == $REF"
if diff -u "$REF" "$WORK/a.txt" > "$WORK/ref.diff"; then
    pass "schema matches the reference ($(wc -l < "$REF") lines)"
else
    head -60 "$WORK/ref.diff"
    fail "schema differs from $REF — if the change is intended (new migration), run: bash tests/migrate/fresh-bootstrap-check.sh --update"
fi
st=0; COMPOSE_PROJECT_NAME="$PA" MIGRATE_COMPOSE_FILE="$FILES" MIGRATE_PG_USER=infrasafe_app \
    MIGRATE_TARGET_COMMIT="$TARGET" bash scripts/migrate.sh status >/dev/null 2>&1 || st=$?
[ "$st" -eq 0 ] && pass "migrate status on A is clean" || fail "migrate status on A exit $st"

# ===========================================================================
info "2b) R-24 SECURITY DEFINER invariant; R-26 legacy snapshot converges via 050"
M049=database/migrations/049_security_definer_hardening.sql
M050=database/migrations/050_legacy_schema_convergence.sql
# DEFINER-функции вне системных схем и расширений: права только у владельца
# (рантайм — лишь на двух функциях, которые зовёт приложение), search_path
# закреплён с pg_temp последним; CREATE на схеме public — только у владельца.
definer_violations() {
    psql_in "$1" "$2" -tA -v ON_ERROR_STOP=1 <<'SQL'
SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
   AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
   AND (EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                 WHERE a.grantee <> p.proowner
                   AND NOT (pg_get_userbyid(a.grantee) = 'infrasafe_runtime'
                            AND p.oid IN (to_regprocedure('public.refresh_transformer_analytics()'),
                                          to_regprocedure('public.refresh_mv_transformer_load()'))))
        OR NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%pg_temp'))
UNION ALL
SELECT 'CREATE ON SCHEMA public TO ' || CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
  FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
 WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE' AND a.grantee <> n.nspowner;
SQL
}
apply_sql() { psql_in "$1" "$2" -1 -v ON_ERROR_STOP=1 < "$3" >"$WORK/apply.log" 2>&1; }
same_fp() { bash scripts/schema-fingerprint.sh "$CA" "$1" | diff -u "$2" - > "$WORK/fp.diff"; }

v="$(definer_violations "$CA" infrasafe)"
[ -z "$v" ] && pass "R-24: SECURITY DEFINER functions — owner-only (runtime on the allowlist), pinned search_path; no foreign CREATE on public" \
    || fail "R-24: SECURITY DEFINER violations: $v"

# Канон: повторный прогон 049 и 050 не меняет отпечатка (050 — строгий no-op).
apply_sql "$CA" infrasafe "$M049" && apply_sql "$CA" infrasafe "$M050" && same_fp infrasafe "$WORK/a.txt" \
    && pass "049 + 050 re-applied on the canonical database: fingerprint unchanged" \
    || { head -40 "$WORK/fp.diff" "$WORK/apply.log"; fail "049/050 re-run changed the canonical database"; }

L=legacy_r26
psql_in "$CA" postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE $L TEMPLATE infrasafe" >/dev/null
psql_in "$CA" "$L" < tests/migrate/legacy-snapshot-fixture.sql >/dev/null
same_fp "$L" "$REF" && fail "legacy fixture had no effect" || pass "legacy fixture applied ($(grep -c '^[-+][a-z]' "$WORK/fp.diff") fingerprint lines differ)"
psql_in "$CA" "$L" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
INSERT INTO logs ("timestamp", log_level, message) VALUES
  ('2025-11-15 10:00+00', 'INFO', 'r26 prev month'), ('2025-12-15 10:00+00', 'ERROR', 'r26 current month');
INSERT INTO users (username, email, password_hash, is_active, active, password) VALUES
  ('r26-a', 'r26-a@example.invalid', 'h', true, false, NULL),
  ('r26-b', 'r26-b@example.invalid', 'h', false, false, 'legacy-plaintext');
SQL
psql_in "$CA" "$L" -c 'SELECT refresh_transformer_analytics()' >/dev/null 2>&1 \
    && fail "fixture does not reproduce the defect: logs insert for today succeeded before 050" \
    || pass "before 050: refresh_transformer_analytics() fails (no logs partition for today)"
logs_rows() { psql_in "$CA" "$L" -tA -c "SELECT log_id, \"timestamp\", log_level, message FROM logs WHERE message LIKE 'r26 %' ORDER BY log_id"; }
logs_before="$(logs_rows)"

# Данные, которые 050 обязана отвергнуть, а не потерять молча.
apply_sql "$CA" "$L" "$M050" && fail "050 dropped a non-empty users.password" \
    || { grep -q 'users.password' "$WORK/apply.log" && pass "050 refuses a non-empty users.password" || fail "050 failed for another reason: $(cat "$WORK/apply.log")"; }
psql_in "$CA" "$L" -v ON_ERROR_STOP=1 -c "UPDATE users SET password = '' WHERE username = 'r26-b'" \
    -c "UPDATE users SET email = NULL WHERE username = 'r26-b'" >/dev/null
apply_sql "$CA" "$L" "$M050" && fail "050 set NOT NULL over a NULL users.email" \
    || { grep -q 'users.email' "$WORK/apply.log" && pass "050 refuses NULL users.email" || fail "050 failed for another reason: $(cat "$WORK/apply.log")"; }
psql_in "$CA" "$L" -v ON_ERROR_STOP=1 -c "UPDATE users SET email = 'r26-b@example.invalid' WHERE username = 'r26-b'" >/dev/null

apply_sql "$CA" "$L" "$M050" && pass "050 applied to the legacy database" || fail "050 on legacy: $(cat "$WORK/apply.log")"
same_fp "$L" "$REF" && pass "legacy database after 050: fingerprint == $REF" \
    || { head -60 "$WORK/fp.diff"; fail "legacy database after 050 differs from the reference"; }
[ "$(logs_rows)" = "$logs_before" ] && [ -n "$logs_before" ] && pass "logs rows preserved (ids, timestamps, levels, messages)" \
    || fail "logs rows changed: before='$logs_before' after='$(logs_rows)'"
n="$(psql_in "$CA" "$L" -tA -c "SELECT count(*) FROM users WHERE username = 'r26-a' AND is_active")"
[ "$n" = 1 ] && pass "users.is_active kept as is (the dropped users.active disagreed)" || fail "users.is_active changed"
psql_in "$CA" "$L" -v ON_ERROR_STOP=1 -c 'SET ROLE infrasafe_runtime' -c 'SELECT refresh_transformer_analytics()' >/dev/null \
    && psql_in "$CA" "$L" -v ON_ERROR_STOP=1 -c 'SELECT archive_daily_analytics()' >/dev/null \
    && [ "$(psql_in "$CA" "$L" -tA -c "SELECT count(*) FROM logs WHERE \"timestamp\" >= current_date")" = 2 ] \
    && pass "after 050: refresh_transformer_analytics() (as runtime) and archive_daily_analytics() log for today" \
    || fail "analytics functions still fail on the converged legacy database"
v="$(definer_violations "$CA" "$L")"
[ -z "$v" ] && pass "R-24 invariant holds on the converged legacy database" || fail "R-24 violations on legacy: $v"
bash scripts/schema-fingerprint.sh "$CA" "$L" > "$WORK/l1.txt"
apply_sql "$CA" "$L" "$M050" && same_fp "$L" "$WORK/l1.txt" && pass "050 re-applied on the converged database: no-op" \
    || { head -40 "$WORK/fp.diff" "$WORK/apply.log"; fail "050 is not idempotent"; }
psql_in "$CA" postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE $L" >/dev/null

# ===========================================================================
info "3) data + backup (database/backup-cron.sh, container mode)"
psql_in "$CA" infrasafe -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO buildings (name, address, town, geom)
  SELECT 'Здание ' || g, 'ул. Тестовая, ' || g, 'Ташкент', ST_SetSRID(ST_MakePoint(69.2 + g / 100.0, 41.3), 4326)
  FROM generate_series(1, 20) g;
INSERT INTO controllers (serial_number, status, building_id)
  SELECT 'SN-' || building_id, 'online', building_id FROM buildings;
INSERT INTO metrics (controller_id, "timestamp")
  SELECT c.controller_id, now() - g * interval '1 minute' FROM controllers c, generate_series(1, 50) g;
INSERT INTO users (username, email, password_hash) VALUES ('dr-check', 'dr-check@example.invalid', 'not-a-hash');
SQL
snapshot_lines "$CA" > "$WORK/a.data"
rows="$(awk -F'\t' '{s+=$2} END {print s}' "$WORK/a.data")"
[ "$rows" -gt 0 ] && pass "data loaded: $(wc -l < "$WORK/a.data") tables, $rows rows" || fail "no data loaded"

backup() {  # backup <dir> [ENV=VAL ...] — runs backup-cron.sh, echoes nothing, returns its code
    local dir="$1"; shift
    env "$@" BACKUP_LOCAL_DIR="$dir" BACKUP_LOCKFILE="$WORK/lock" bash database/backup-cron.sh 2>>"$WORK/backup.log"
}
rc=0; backup "$WORK/bk" POSTGRES_CONTAINER="$CA" || rc=$?
dump="$(ls "$WORK"/bk/infrasafe_*.sql.gz 2>/dev/null || true)"
globals="$(ls "$WORK"/bk/infrasafe-globals_*.sql.gz 2>/dev/null || true)"
[ "$rc" -eq 0 ] && pass "backup-cron.sh exit 0" || fail "backup-cron.sh exit $rc: $(tail -3 "$WORK/backup.log")"
[ -n "$dump" ] && [ -n "$globals" ] && pass "dump + globals written ($(du -h "$dump" | cut -f1) + $(du -h "$globals" | cut -f1))" \
    || fail "files missing: dump='$dump' globals='$globals'"
# Распаковка в файл, а не `gzip -dc | grep -q`: grep -q закрывает канал на
# первом совпадении, gzip получает SIGPIPE, и под pipefail проверка лжёт.
gzip -dc "$dump" > "$WORK/dump.sql"; gzip -dc "$globals" > "$WORK/globals.sql"
grep -q '^GRANT .* TO infrasafe_runtime;' "$WORK/dump.sql" && pass "dump carries infrasafe_runtime grants" || fail "no runtime GRANTs in dump"
grep -q '^CREATE ROLE infrasafe_runtime;' "$WORK/globals.sql" && pass "globals carry the runtime role" || fail "no runtime role in globals"
[ "$(stat -c %a "$dump" 2>/dev/null || stat -f %Lp "$dump")" = 600 ] && pass "dump is mode 600" || fail "dump mode is not 600"

rc=0; backup "$WORK/bad1" POSTGRES_CONTAINER="$TAG-no-such-container" || rc=$?
[ "$rc" -eq 2 ] && [ -z "$(ls -A "$WORK/bad1" 2>/dev/null)" ] && pass "missing container → exit 2, no file" || fail "missing container: exit $rc, files: $(ls -A "$WORK/bad1" 2>/dev/null)"
rc=0; backup "$WORK/bad2" POSTGRES_CONTAINER="$CA" DB_NAME=no_such_db || rc=$?
[ "$rc" -eq 2 ] && [ -z "$(ls -A "$WORK/bad2" 2>/dev/null)" ] && pass "missing database → exit 2, no file" || fail "missing database: exit $rc, files: $(ls -A "$WORK/bad2" 2>/dev/null)"
rc=0; backup "$WORK/bad3" POSTGRES_CONTAINER="$CA" 'DB_NAME=x;y' || rc=$?
[ "$rc" -eq 1 ] && [ -z "$(ls -A "$WORK/bad3" 2>/dev/null)" ] && pass "invalid DB_NAME → exit 1, no file" || fail "invalid DB_NAME: exit $rc"

# pg_dumpall отказывает (так бывает с несуперпользователем в TCP-режиме): дамп
# базы обязан всё равно уехать off-host и пройти retention, а прогон — выйти 2.
# Отказ имитирует обёртка над docker; off-host — локальный каталог через scp.
mkdir -p "$WORK/shim" "$WORK/offhost" "$WORK/gfail"
real_docker="$(command -v docker)"
printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = pg_dumpall ] && { echo "shim: pg_dumpall refused" >&2; exit 1; }; done\nexec %q "$@"\n' "$real_docker" > "$WORK/shim/docker"
chmod +x "$WORK/shim/docker"
touch -t 202001010000 "$WORK/gfail/infrasafe_20200101T000000Z.sql.gz" "$WORK/gfail/infrasafe_20200101T000000Z.sql.gz.partial"
rc=0; backup "$WORK/gfail" PATH="$WORK/shim:$PATH" POSTGRES_CONTAINER="$CA" SCP_TARGET="$WORK/offhost" || rc=$?
[ "$rc" -eq 2 ] && pass "globals failure → exit 2 at the end" || fail "globals failure: exit $rc (want 2)"
ls "$WORK"/offhost/infrasafe_2*.sql.gz >/dev/null 2>&1 && [ -z "$(ls "$WORK"/offhost/infrasafe-globals_* 2>/dev/null)" ] \
    && pass "database dump still uploaded off-host (without globals)" || fail "off-host after globals failure: $(ls -A "$WORK/offhost")"
[ ! -e "$WORK/gfail/infrasafe_20200101T000000Z.sql.gz" ] && [ ! -e "$WORK/gfail/infrasafe_20200101T000000Z.sql.gz.partial" ] \
    && pass "retention ran: old dump and stale .partial removed" || fail "retention skipped: $(ls -A "$WORK/gfail")"

# backup-database.sh — the manual wrapper: finds the container through its own compose.
rc=0; COMPOSE_PROJECT_NAME="$PA" BACKUP_LOCAL_DIR="$WORK/manual" BACKUP_LOCKFILE="$WORK/lock" \
    bash backup-database.sh >"$WORK/manual.log" 2>&1 || rc=$?
[ "$rc" -eq 0 ] && ls "$WORK"/manual/infrasafe_*.sql.gz >/dev/null 2>&1 \
    && pass "backup-database.sh (compose-resolved container) exit 0 + dump" || fail "backup-database.sh exit $rc: $(tail -5 "$WORK/manual.log")"

# ===========================================================================
info "4) restore into a second fresh database B"
CB="$(bootstrap "$PB")"
[ -n "$CB" ] && pass "postgres B up (fresh, migrated)" || { fail "postgres B not up"; exit 1; }
# Тот же предохранитель, что в docs/backup-setup: в чистой базе нет пользователей.
n="$(psql_in "$CB" infrasafe -tA -c 'SELECT count(*) FROM users')"
[ "$n" = 0 ] && pass "restore target is a fresh database (0 users)" || { fail "restore target has $n users — refusing to drop"; exit 1; }
psql_in "$CB" postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE infrasafe WITH (FORCE)' -c 'CREATE DATABASE infrasafe'
# Роли, созданные bootstrap'ом B, уже есть: «role already exists» на CREATE ROLE
# ожидаемы, ALTER ROLE после них применяет атрибуты и пароли из бэкапа.
psql_in "$CB" postgres < "$WORK/globals.sql" >/dev/null 2>"$WORK/globals.err" || true
grep -v 'already exists' "$WORK/globals.err" | grep -q 'ERROR' \
    && fail "globals restore: $(grep ERROR "$WORK/globals.err" | grep -v 'already exists' | head -3)" \
    || pass "globals restored (only 'already exists' notices)"
rc=0; psql_in "$CB" infrasafe -v ON_ERROR_STOP=1 < "$WORK/dump.sql" >/dev/null 2>"$WORK/restore.err" || rc=$?
[ "$rc" -eq 0 ] && pass "dump restored with ON_ERROR_STOP=1" || fail "restore exit $rc: $(head -5 "$WORK/restore.err")"

bash scripts/schema-fingerprint.sh "$CB" > "$WORK/b.txt"
diff -u "$WORK/a.txt" "$WORK/b.txt" > "$WORK/ab.diff" && pass "restored schema fingerprint == source ($(wc -l < "$WORK/b.txt") lines)" \
    || { head -40 "$WORK/ab.diff"; fail "restored schema differs from source"; }
snapshot_lines "$CB" > "$WORK/b.data"
diff -u "$WORK/a.data" "$WORK/b.data" > "$WORK/data.diff" && pass "restored data == source ($(wc -l < "$WORK/b.data") tables, $rows rows, row-level md5)" \
    || { head -20 "$WORK/data.diff"; fail "restored data differs from source"; }
st=0; COMPOSE_PROJECT_NAME="$PB" MIGRATE_COMPOSE_FILE="$FILES" MIGRATE_PG_USER=infrasafe_app \
    MIGRATE_TARGET_COMMIT="$TARGET" bash scripts/migrate.sh status >/dev/null 2>&1 || st=$?
[ "$st" -eq 0 ] && pass "migrate status on restored B is clean" || fail "migrate status on B exit $st"

echo ""
info "summary: pass=$PASS fail=$FAIL"
