#!/usr/bin/env bash
#
# run-migrate-tests.sh — PR-1a (AUD-002): e2e harness for scripts/migrate.sh.
#
# Brings up a throwaway postgres, seeds a synthetic prod-like schema (the 33
# baseline sentinel objects), and exercises the runner end-to-end: fail-close,
# baseline (one-txn + sentinel matrix + allowlist guard + ACL REVOKE), status
# (drift / db-only), up (apply via pinned blob + record, no-op repeat, SQL-error
# not recorded), the migrate_lock row-mutex, force-unlock, repair-acl, and the
# pinned-blob guarantee (a dirtied worktree file is ignored).
#
# `up` test migrations are injected as DANGLING git commits built with a TEMP
# index (GIT_INDEX_FILE) so the working tree, the real index, and branches are
# never touched. Run: npm run migrate:test   (or: bash tests/migrate/run-migrate-tests.sh)

set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"

COMPOSE="$HERE/docker-compose.migrate-test.yml"
SEED="$HERE/synthetic-baseline-seed.sql"
PGDB="infrasafe_migrate_test"

# The harness builds synthetic migration targets with `git commit-tree`, which
# REQUIRES a committer identity. Dev machines have a global one; fresh CI runners
# do NOT — there, commit-tree fails and returns empty, so the target commit never
# resolves and every runner subcommand dies at require_target. Provide a scoped
# identity via env (not `git config`, so the user's/global config is untouched).
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-migrate-e2e}"
export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-migrate-e2e@infrasafe.local}"
export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-migrate-e2e}"
export GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-migrate-e2e@infrasafe.local}"

GREEN='\033[0;32m'; RED='\033[0;31m'; YELLOW='\033[1;33m'; NC='\033[0m'
PASS=0; FAIL=0
pass() { echo -e "${GREEN}  ✓ $*${NC}"; PASS=$((PASS + 1)); }
fail() { echo -e "${RED}  ✗ $*${NC}"; FAIL=$((FAIL + 1)); }
info() { echo -e "${YELLOW}» $*${NC}"; }

cleanup() {
    local rc=$?
    trap - EXIT
    info "tearing down ephemeral postgres"
    docker compose -f "$COMPOSE" down -v --remove-orphans >/dev/null 2>&1 || true
    # restore ONLY the file step 11 dirties — never the whole dir (that would nuke
    # unrelated uncommitted changes like README/new migrations).
    git checkout -- database/migrations/022_uk_outbox.sql >/dev/null 2>&1 || true
    if [ "$rc" -eq 0 ] && [ "$FAIL" -eq 0 ]; then
        echo -e "${GREEN}ALL MIGRATE E2E PASSED ($PASS assertions)${NC}"
    else
        echo -e "${RED}MIGRATE E2E FAILED (pass=$PASS fail=$FAIL rc=$rc)${NC}"
        [ "$rc" -eq 0 ] && exit 1
    fi
    exit "$rc"
}
trap cleanup EXIT

# --- helpers ---------------------------------------------------------------
tpsql() { docker compose -f "$COMPOSE" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$PGDB" -tA "$@"; }

# run the runner; usage: migrate <target_sha> <subcommand...>; echoes nothing,
# returns the runner's exit code (callers capture it).
migrate() {
    local target="$1"; shift
    MIGRATE_COMPOSE_FILE="$COMPOSE" MIGRATE_PG_SERVICE=postgres MIGRATE_PG_USER=postgres \
        MIGRATE_PG_DB="$PGDB" MIGRATE_TARGET_COMMIT="$target" \
        bash scripts/migrate.sh "$@"
}

# build a dangling commit = BASELINE_TARGET + one migration file, without touching
# the working tree / index / branches. echoes the commit SHA. Based on
# BASELINE_TARGET (003-034 only) so an `up`-test adds exactly ONE pending file,
# regardless of real 035+ migrations present in HEAD.
commit_with() {  # $1=filename  $2=content
    local fn="$1" content="$2" idx blob tree commit
    idx="$(mktemp)"
    GIT_INDEX_FILE="$idx" git read-tree "$BASELINE_TARGET"
    blob="$(printf '%s' "$content" | git hash-object -w --stdin)"
    GIT_INDEX_FILE="$idx" git update-index --add --cacheinfo "100644,$blob,database/migrations/$fn"
    tree="$(GIT_INDEX_FILE="$idx" git write-tree)"
    commit="$(git commit-tree "$tree" -p "$BASELINE_TARGET" -m "e2e: $fn")"
    rm -f "$idx"
    echo "$commit"
}

# Stable baseline target: HEAD's tree with database/migrations/ pruned to ONLY the
# 33 frozen allowlist files (003-034). Real migrations beyond the allowlist (035
# voltage rule, 036+) live in HEAD and go through `up` on prod — they must NOT be
# in the baseline target, or `baseline` would reject them and `status` would count
# them pending. Echoes the dangling commit SHA. Future-proofs the harness as new
# migrations land.
build_baseline_target() {
    local idx tree commit p fn allow
    idx="$(mktemp)"
    GIT_INDEX_FILE="$idx" git read-tree HEAD
    allow="$(node scripts/lib/migrate-discover.js allowlist)"
    while IFS= read -r p; do
        [ -z "$p" ] && continue
        fn="${p##*/}"
        printf '%s\n' "$allow" | grep -qxF -- "$fn" \
            || GIT_INDEX_FILE="$idx" git update-index --force-remove "$p"
    done < <(git ls-tree -r --name-only HEAD -- database/migrations/ | grep -E '\.sql$')
    tree="$(GIT_INDEX_FILE="$idx" git write-tree)"
    commit="$(git commit-tree "$tree" -p HEAD -m 'e2e: baseline target (003-034 only)')"
    rm -f "$idx"
    echo "$commit"
}

count_applied() { tpsql -c "SELECT count(*) FROM schema_migrations"; }
runtime_grants_on_runner() {
    tpsql -c "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee='infrasafe_runtime' AND table_schema='public' AND table_name IN ('schema_migrations','migrate_lock')"
}

# --- bring up + seed -------------------------------------------------------
BASELINE_TARGET="$(build_baseline_target)"
# Fail loudly if the synthetic target didn't build (e.g. no git identity → empty
# commit-tree): otherwise every runner subcommand dies at require_target with a
# confusing exit-1 cascade instead of a clear cause.
git rev-parse --verify --quiet "${BASELINE_TARGET:-}^{commit}" >/dev/null \
    || { echo "FATAL: could not build BASELINE_TARGET (git commit-tree failed — identity? git plumbing?)"; exit 1; }
info "baseline target (003-034 only): $(git rev-parse --short "$BASELINE_TARGET") (HEAD $(git rev-parse --short HEAD))"

info "starting ephemeral postgres (project infrasafe-migrate-test)"
docker compose -f "$COMPOSE" up -d >/dev/null
# Robust readiness gate. The postgres image runs a TEMPORARY bootstrap server
# during initdb (to create POSTGRES_DB + run init scripts), then shuts it down
# and restarts the real server. A single pg_isready/one-shot query can catch
# that transient server, after which the seed load hits "server closed the
# connection unexpectedly" — seen on CI, not locally, purely from timing. So we
# require a REAL query (`SELECT 1`) to succeed on TWO consecutive attempts a
# second apart: the bootstrap→restart window cannot yield two in a row, so this
# is provably past init.
ready=0
for i in $(seq 1 60); do
    if docker compose -f "$COMPOSE" exec -T postgres psql -U postgres -d "$PGDB" -tAc 'SELECT 1' >/dev/null 2>&1; then
        ready=$((ready + 1))
        [ "$ready" -ge 2 ] && break
    else
        ready=0
    fi
    sleep 1
done
[ "$ready" -ge 2 ] || { echo "postgres did not become ready in time"; exit 1; }
docker compose -f "$COMPOSE" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$PGDB" -q < "$SEED"
info "synthetic baseline seed loaded"

# ===========================================================================
info "1) fail-close before baseline (no schema_migrations table)"
rc=0; migrate "$BASELINE_TARGET" status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && pass "status fail-closes with exit 2" || fail "status exit $rc (want 2)"
rc=0; migrate "$BASELINE_TARGET" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 2 ] && pass "up fail-closes with exit 2" || fail "up exit $rc (want 2)"

# ===========================================================================
info "2) baseline: sentinel matrix passes, marks 33 applied, both tables, ACL revoked"
rc=0; migrate "$BASELINE_TARGET" baseline >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "baseline exit 0" || fail "baseline exit $rc (want 0)"
n="$(count_applied)"; [ "$n" = "33" ] && pass "schema_migrations has 33 rows" || fail "rows=$n (want 33)"
t="$(tpsql -c "SELECT (to_regclass('public.migrate_lock') IS NOT NULL)")"
[ "$t" = "t" ] && pass "migrate_lock table created" || fail "migrate_lock missing"
g="$(runtime_grants_on_runner)"; [ "$g" = "0" ] && pass "ACL: runtime has 0 grants on runner tables" || fail "runtime grants=$g (want 0)"

# ===========================================================================
info "3) baseline refuses to re-run once schema_migrations exists"
rc=0; migrate "$BASELINE_TARGET" baseline >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] && pass "second baseline exits 1" || fail "second baseline exit $rc (want 1)"

# ===========================================================================
info "4) status clean: 33 applied, 0 pending, exit 0"
out="$(migrate "$BASELINE_TARGET" status 2>/dev/null)"; rc=$?
echo "$out" | grep -q "applied=33 pending=0 drift=0 db_only=0" && pass "status reports applied=33 pending=0" || fail "status: $out"
[ "${rc:-0}" -eq 0 ] && pass "status exit 0 when clean" || fail "status exit $rc"

# ===========================================================================
info "5) ACL: manual grant → status warns → repair-acl restores"
tpsql -c "GRANT SELECT ON schema_migrations TO infrasafe_runtime" >/dev/null
warnout="$(migrate "$BASELINE_TARGET" status 2>&1 >/dev/null || true)"
echo "$warnout" | grep -qi "ACL" && pass "status warns on ACL violation" || fail "no ACL warning: $warnout"
migrate "$BASELINE_TARGET" repair-acl >/dev/null 2>&1
g="$(runtime_grants_on_runner)"; [ "$g" = "0" ] && pass "repair-acl re-revoked (0 grants)" || fail "after repair-acl grants=$g"

# ===========================================================================
info "6) up applies a new migration from a pinned commit, records it, then no-ops"
C1="$(commit_with "035_e2e_marker.sql" $'BEGIN;\nCREATE TABLE e2e_marker_035 (id int);\nCOMMIT;\n')"
rc=0; migrate "$C1" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "up exit 0" || fail "up exit $rc"
n="$(count_applied)"; [ "$n" = "34" ] && pass "schema_migrations now 34" || fail "rows=$n (want 34)"
t="$(tpsql -c "SELECT (to_regclass('public.e2e_marker_035') IS NOT NULL)")"
[ "$t" = "t" ] && pass "035 actually executed (table exists)" || fail "035 table missing"
rc=0; migrate "$C1" up >/dev/null 2>&1 || rc=$?
n="$(count_applied)"; [ "$rc" -eq 0 ] && [ "$n" = "34" ] && pass "second up is a no-op (still 34)" || fail "re-up rc=$rc rows=$n"
# 035_e2e_marker exists only in commit C1, not HEAD — drop its record so later
# HEAD-target status checks don't see it as db-only drift.
tpsql -c "DELETE FROM schema_migrations WHERE filename='035_e2e_marker.sql'" >/dev/null

# ===========================================================================
info "7) drift: an edited applied-migration checksum makes status exit 5"
# Сохраняем ИСХОДНЫЙ checksum и возвращаем его же. Прежний вариант (DELETE +
# `up || true`) чинить состояние не мог: 022 не идемпотентна, её переприменение
# падает на уже существующих объектах, `|| true` это глотал — и БД оставалась с
# одной pending-миграцией до конца прогона. Латентный дефект: он не ломал ни один
# из тогдашних шагов, но отравлял любой следующий `up` (что и вскрылось на 14).
orig_ck="$(tpsql -c "SELECT checksum FROM schema_migrations WHERE filename='022_uk_outbox.sql'")"
[ -n "$orig_ck" ] && pass "checksum 022 захвачен до порчи" || fail "не удалось прочитать checksum 022"
tpsql -c "UPDATE schema_migrations SET checksum='deadbeef' WHERE filename='022_uk_outbox.sql'" >/dev/null
rc=0; migrate "$BASELINE_TARGET" status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 5 ] && pass "checksum drift → status exit 5" || fail "drift status exit $rc (want 5)"
tpsql -c "UPDATE schema_migrations SET checksum='$orig_ck' WHERE filename='022_uk_outbox.sql'" >/dev/null
rc=0; migrate "$BASELINE_TARGET" status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "checksum восстановлен — status снова чистый" || fail "после восстановления status exit $rc (want 0)"

# ===========================================================================
info "8) db-only: a recorded file absent from target makes status exit 5"
tpsql -c "INSERT INTO schema_migrations(filename,checksum) VALUES ('999_ghost.sql','x')" >/dev/null
rc=0; migrate "$BASELINE_TARGET" status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 5 ] && pass "db-only → status exit 5" || fail "db-only status exit $rc (want 5)"
tpsql -c "DELETE FROM schema_migrations WHERE filename='999_ghost.sql'" >/dev/null

# ===========================================================================
info "9) migrate_lock row-mutex: a foreign lock blocks up; force-unlock clears it"
tpsql -c "INSERT INTO migrate_lock(id,locked_by,locked_at) VALUES (1,'someone-else',now())" >/dev/null
rc=0; migrate "$BASELINE_TARGET" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] && pass "up aborts while lock held (exit 1)" || fail "locked up exit $rc (want 1)"
held="$(tpsql -c "SELECT count(*) FROM migrate_lock WHERE id=1")"
[ "$held" = "1" ] && pass "foreign lock NOT stolen by aborted run" || fail "lock rows=$held (want 1)"
migrate "$BASELINE_TARGET" force-unlock >/dev/null 2>&1
held="$(tpsql -c "SELECT count(*) FROM migrate_lock WHERE id=1")"
[ "$held" = "0" ] && pass "force-unlock cleared the lock" || fail "after force-unlock rows=$held"

# ===========================================================================
info "10) a failing migration is NOT recorded and the lock is released"
before="$(count_applied)"
C2="$(commit_with "036_e2e_bad.sql" $'BEGIN;\nSELECT this_is_not_valid_sql_function();\nCOMMIT;\n')"
rc=0; migrate "$C2" up >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "failing migration → up non-zero" || fail "bad up exit $rc (want non-zero)"
after="$(count_applied)"; [ "$after" = "$before" ] && pass "failed migration not recorded" || fail "rows $before→$after"
rec="$(tpsql -c "SELECT count(*) FROM schema_migrations WHERE filename='036_e2e_bad.sql'")"
[ "$rec" = "0" ] && pass "036 absent from schema_migrations" || fail "036 recorded"
held="$(tpsql -c "SELECT count(*) FROM migrate_lock WHERE id=1")"
[ "$held" = "0" ] && pass "lock released after failed up" || fail "lock stuck after fail (rows=$held)"

# ===========================================================================
info "11) pinned-blob: a dirtied worktree migration file is ignored (target blob wins)"
echo "-- e2e junk appended to worktree (must be ignored by runner)" >> database/migrations/022_uk_outbox.sql
rc=0; migrate "$BASELINE_TARGET" status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "worktree edit ignored — status still clean (reads target blob)" || fail "status exit $rc with dirty worktree (want 0)"
git checkout -- database/migrations/022_uk_outbox.sql

# ===========================================================================
info "12) fresh-init: 99_schema_migrations_baseline.sql self-declares 003-017"
docker compose -f "$COMPOSE" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$PGDB" -q \
    -c "CREATE DATABASE fresh_init_test" >/dev/null 2>&1
docker compose -f "$COMPOSE" exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d fresh_init_test -q \
    < database/init/99_schema_migrations_baseline.sql >/dev/null 2>&1 && pass "99_ runs clean on a fresh DB" || fail "99_ failed to execute"
fi_n="$(docker compose -f "$COMPOSE" exec -T postgres psql -tA -U postgres -d fresh_init_test -c "SELECT count(*) FROM schema_migrations")"
[ "$fi_n" = "16" ] && pass "fresh-init declared 16 migrations (003-017)" || fail "fresh-init rows=$fi_n (want 16)"
fi_max="$(docker compose -f "$COMPOSE" exec -T postgres psql -tA -U postgres -d fresh_init_test -c "SELECT max(left(filename,3)) FROM schema_migrations")"
[ "$fi_max" = "017" ] && pass "highest declared migration is 017 (018+ left for up)" || fail "fresh-init max=$fi_max (want 017)"
fi_lock="$(docker compose -f "$COMPOSE" exec -T postgres psql -tA -U postgres -d fresh_init_test -c "SELECT (to_regclass('public.migrate_lock') IS NOT NULL)")"
[ "$fi_lock" = "t" ] && pass "fresh-init created migrate_lock" || fail "fresh-init migrate_lock missing"

# ===========================================================================
info "13) image-mode discover_js: runner works with NO host node (prod path)"
# MIGRATE_NODE_MODE=image forces the container fallback even though this dev host
# HAS node — reproducing exactly what prod does (node only inside an image). The
# invariant: image-mode must yield the SAME reconcile as host-mode. This drives
# discover (ls-tree → image node) AND file_checksum (git show → image node) — a
# differing checksum or discovery would flip an applied file to drift/pending and
# diverge the lines. Regression guard for the node-not-found prod bug. (We compare
# to host-mode rather than hardcode counts, since earlier steps mutated state.)
host_line="$(migrate "$BASELINE_TARGET" status 2>/dev/null | grep '^migrate-status:' || true)"
img_line="$(MIGRATE_COMPOSE_FILE="$COMPOSE" MIGRATE_PG_SERVICE=postgres MIGRATE_PG_USER=postgres \
    MIGRATE_PG_DB="$PGDB" MIGRATE_TARGET_COMMIT="$BASELINE_TARGET" \
    MIGRATE_NODE_MODE=image MIGRATE_NODE_SERVICE=mignode \
    bash scripts/migrate.sh status 2>/dev/null | grep '^migrate-status:' || true)"
[ -n "$img_line" ] && pass "image-mode status ran (node via image)" || fail "image-mode produced no status line"
[ -n "$img_line" ] && [ "$img_line" = "$host_line" ] \
    && pass "image-mode reconcile identical to host-mode ($img_line)" \
    || fail "host[$host_line] != image[$img_line]"
# invalid mode is rejected loudly
rc=0; MIGRATE_COMPOSE_FILE="$COMPOSE" MIGRATE_PG_USER=postgres MIGRATE_PG_DB="$PGDB" \
    MIGRATE_TARGET_COMMIT="$BASELINE_TARGET" MIGRATE_NODE_MODE=bogus \
    bash scripts/migrate.sh status >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 1 ] && pass "invalid MIGRATE_NODE_MODE rejected (exit 1)" || fail "bogus mode exit $rc (want 1)"

# ===========================================================================
# [M-12b / PR-2b] Прогоняем НАСТОЯЩИЙ файл миграции 040, а не синтетический
# аналог: смысл шага — поймать расхождение между тем, что мы задеплоим, и тем,
# что проверили. Строится тот же dangling-commit поверх BASELINE_TARGET, поэтому
# 040 оказывается единственным pending-файлом независимо от реальных 035-039.
#
# Обязан идти ПОСЛЕ шага 13: после него 040 остаётся записанным в
# schema_migrations, а в BASELINE_TARGET его нет → любой последующий
# `status $BASELINE_TARGET` увидел бы db-only drift и вышел с 5.
info "14) миграция 040: fail-closed на грязных данных, затем применяется и держит домен"
MIG040="database/migrations/040_water_lines_status_check.sql"
[ -f "$MIG040" ] && pass "040 найдена в рабочем дереве" || fail "040 отсутствует: $MIG040"
C040="$(commit_with "040_water_lines_status_check.sql" "$(cat "$MIG040")")"

# Предусловие. Без него шаг лжёт: если от предыдущих шагов осталась чужая
# pending-миграция, `up` потащит её тоже, упадёт на ней — и 14a «пройдёт» по
# неверной причине (ждём non-zero и получаем его не от 040). Ровно это и
# произошло до фикса шага 7.
pre="$(migrate "$BASELINE_TARGET" status 2>/dev/null | grep '^migrate-status:' || true)"
echo "$pre" | grep -q "pending=0 drift=0 db_only=0" \
    && pass "предусловие: перед 14 нет посторонних pending/drift ($pre)" \
    || fail "грязное состояние перед 14 — шаг недостоверен: $pre"

# 14a. Грязная строка → миграция ОБЯЗАНА упасть и не записаться (fail-closed).
tpsql -c "INSERT INTO water_lines(main_path, status) VALUES (1, 'broken')" >/dev/null
before="$(count_applied)"
rc=0; migrate "$C040" up >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "040 падает при значении вне домена (exit $rc)" || fail "040 применилась на грязных данных (exit 0)"
after="$(count_applied)"
[ "$after" = "$before" ] && pass "упавшая 040 не записана в schema_migrations" || fail "rows $before→$after"
c="$(tpsql -c "SELECT count(*) FROM pg_constraint WHERE conname='water_lines_status_check'")"
[ "$c" = "0" ] && pass "констрейнт не создан при откате транзакции" || fail "констрейнт остался после падения"
held="$(tpsql -c "SELECT count(*) FROM migrate_lock WHERE id=1")"
[ "$held" = "0" ] && pass "замок освобождён после падения 040" || fail "замок завис (rows=$held)"

# 14b. Данные вычищены → применяется.
tpsql -c "DELETE FROM water_lines WHERE status NOT IN ('active','maintenance','inactive')" >/dev/null
rc=0; migrate "$C040" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "040 применяется на чистых данных (exit 0)" || fail "040 exit $rc (want 0)"
rec="$(tpsql -c "SELECT count(*) FROM schema_migrations WHERE filename='040_water_lines_status_check.sql'")"
[ "$rec" = "1" ] && pass "040 записана в schema_migrations" || fail "040 не записана (rows=$rec)"
c="$(tpsql -c "SELECT count(*) FROM pg_constraint WHERE conname='water_lines_status_check'")"
[ "$c" = "1" ] && pass "констрейнт создан" || fail "констрейнт отсутствует"
# Валидный, а не NOT VALID — иначе старые строки остались бы непроверенными.
v="$(tpsql -c "SELECT convalidated FROM pg_constraint WHERE conname='water_lines_status_check'")"
[ "$v" = "t" ] && pass "констрейнт сразу VALID (не NOT VALID)" || fail "convalidated=$v (want t)"

# 14c. Домен реально держится: невалидные записи отбиваются, валидные проходят.
rc=0; tpsql -c "INSERT INTO water_lines(main_path, status) VALUES (2, 'broken')" >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "INSERT со статусом вне домена отвергнут" || fail "INSERT 'broken' прошёл"
for st in active maintenance inactive; do
    rc=0; tpsql -c "INSERT INTO water_lines(main_path, status) VALUES (3, '$st')" >/dev/null 2>&1 || rc=$?
    [ "$rc" -eq 0 ] && pass "INSERT со статусом '$st' проходит" || fail "'$st' отвергнут (exit $rc)"
done
rc=0; tpsql -c "INSERT INTO water_lines(main_path, status) VALUES (4, NULL)" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "NULL-статус разрешён явно (колонка nullable)" || fail "NULL отвергнут (exit $rc)"
rc=0; tpsql -c "UPDATE water_lines SET status='broken' WHERE main_path=3" >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "UPDATE в статус вне домена отвергнут" || fail "UPDATE 'broken' прошёл"

# 14d. Идемпотентность: повторный up — no-op, не падает на существующем констрейнте.
rc=0; migrate "$C040" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "повторный up после 040 — no-op (exit 0)" || fail "повторный up exit $rc"

# ===========================================================================
# [B-009] Миграция 041 — сезонное окно. Как и 040, гоняем НАСТОЯЩИЙ файл.
# Строится на BASELINE_TARGET, поэтому 041 — единственная pending; 040 из шага 14
# осталась записанной в БД, но её нет в этой цели, значит `status` показал бы
# db-only drift. Поэтому предусловие здесь проверяет только отсутствие DRIFT по
# checksum, а запись 040 снимаем — она своё уже доказала.
info "15) миграция 041: сезонное окно — формат, парность, откат на грязных данных"
tpsql -c "DELETE FROM schema_migrations WHERE filename='040_water_lines_status_check.sql'" >/dev/null
MIG041="database/migrations/041_alert_rules_season_window.sql"
[ -f "$MIG041" ] && pass "041 найдена в рабочем дереве" || fail "041 отсутствует: $MIG041"
C041="$(commit_with "041_alert_rules_season_window.sql" "$(cat "$MIG041")")"

# 15a. Существующая строка с мусором в будущем окне → миграция обязана упасть.
# Проверяем ровно то, ради чего CHECK и добавляется: он не пускает мусор ДАЖЕ
# если тот появился до миграции.
tpsql -c "ALTER TABLE alert_rules ADD COLUMN season_from CHAR(5)" >/dev/null
tpsql -c "ALTER TABLE alert_rules ADD COLUMN season_to CHAR(5)" >/dev/null
tpsql -c "UPDATE alert_rules SET season_from='13-99', season_to='04-15'" >/dev/null
before="$(count_applied)"
rc=0; migrate "$C041" up >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "041 падает на существующем мусорном значении (exit $rc)" || fail "041 применилась поверх мусора"
after="$(count_applied)"
[ "$after" = "$before" ] && pass "упавшая 041 не записана" || fail "rows $before→$after"
c="$(tpsql -c "SELECT count(*) FROM pg_constraint WHERE conname='alert_rules_season_format_check'")"
[ "$c" = "0" ] && pass "констрейнт формата не создан при откате" || fail "констрейнт остался после падения"

# 15b. Чистим → применяется.
tpsql -c "UPDATE alert_rules SET season_from=NULL, season_to=NULL" >/dev/null
rc=0; migrate "$C041" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "041 применяется на чистых данных" || fail "041 exit $rc (want 0)"
rec="$(tpsql -c "SELECT count(*) FROM schema_migrations WHERE filename='041_alert_rules_season_window.sql'")"
[ "$rec" = "1" ] && pass "041 записана в schema_migrations" || fail "041 не записана (rows=$rec)"
for cn in alert_rules_season_format_check alert_rules_season_pair_check; do
    v="$(tpsql -c "SELECT convalidated FROM pg_constraint WHERE conname='$cn'")"
    [ "$v" = "t" ] && pass "$cn создан и VALID" || fail "$cn: convalidated=$v"
done

# 15c. Контракт формата и парности держится.
rc=0; tpsql -c "UPDATE alert_rules SET season_from='13-01', season_to='04-15'" >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "13-01 отвергнут (месяц > 12)" || fail "13-01 прошёл"
rc=0; tpsql -c "UPDATE alert_rules SET season_from='2026-10-15', season_to='04-15'" >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "формат с годом отвергнут" || fail "2026-10-15 прошёл"
rc=0; tpsql -c "UPDATE alert_rules SET season_from='10-15', season_to=NULL" >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "полузаполненная пара отвергнута" || fail "половина пары прошла"
rc=0; tpsql -c "UPDATE alert_rules SET season_from='10-15', season_to='04-15'" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "валидное окно через Новый год принимается" || fail "10-15..04-15 отвергнуто (exit $rc)"
rc=0; tpsql -c "UPDATE alert_rules SET season_from='02-29', season_to='02-29'" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "02-29 принимается (високосный год)" || fail "02-29 отвергнут"
rc=0; tpsql -c "UPDATE alert_rules SET season_from=NULL, season_to=NULL" >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "снятие окна (оба NULL) принимается" || fail "оба NULL отвергнуты"

# 15d. Идемпотентность.
rc=0; migrate "$C041" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "повторный up после 041 — no-op" || fail "повторный up exit $rc"

# ===========================================================================
# [Q-31] Файл без своего BEGIN/COMMIT runner оборачивает вместе с записью в
# schema_migrations в одну транзакцию. Прежде такой файл шёл в autocommit:
# упавший на втором операторе оставлял первый применённым.
info "16) одна транзакция: миграция без своего BEGIN/COMMIT и запись о ней"
C16a="$(commit_with "090_e2e_tx_partial.sql" $'CREATE TABLE e2e_tx_partial (id int);\nSELECT this_is_not_valid_sql_function();\n')"
before="$(count_applied)"
rc=0; migrate "$C16a" up >/dev/null 2>&1 || rc=$?
[ "$rc" -ne 0 ] && pass "упавшая миграция без BEGIN → up non-zero" || fail "exit $rc (want non-zero)"
t="$(tpsql -c "SELECT (to_regclass('public.e2e_tx_partial') IS NOT NULL)")"
[ "$t" = "f" ] && pass "первый оператор откатился вместе с упавшим" || fail "e2e_tx_partial осталась — частичное применение"
after="$(count_applied)"; [ "$after" = "$before" ] && pass "упавшая не записана" || fail "rows $before→$after"

C16b="$(commit_with "091_e2e_tx_ok.sql" $'CREATE TABLE e2e_tx_ok (id int);\n')"
rc=0; migrate "$C16b" up >/dev/null 2>&1 || rc=$?
rec="$(tpsql -c "SELECT count(*) FROM schema_migrations WHERE filename='091_e2e_tx_ok.sql'")"
[ "$rc" -eq 0 ] && [ "$rec" = "1" ] && pass "миграция без BEGIN применена и записана" || fail "rc=$rc rec=$rec"

# CREATE INDEX CONCURRENTLY в транзакции невозможен — такой файл обязан идти
# прежним путём (как 007), а не падать.
C16c="$(commit_with "092_e2e_concurrently.sql" $'CREATE INDEX CONCURRENTLY IF NOT EXISTS e2e_tx_ok_idx ON e2e_tx_ok (id);\n')"
rc=0; migrate "$C16c" up >/dev/null 2>&1 || rc=$?
i="$(tpsql -c "SELECT (to_regclass('public.e2e_tx_ok_idx') IS NOT NULL)")"
[ "$rc" -eq 0 ] && [ "$i" = "t" ] && pass "CONCURRENTLY применяется вне общей транзакции" || fail "rc=$rc idx=$i"

# ===========================================================================
# [R-24] Пост-условие `up`: SECURITY DEFINER функция, исполняемая PUBLIC или без
# закреплённого search_path, роняет выкатку — даже если сама миграция прошла.
info "17) пост-условие up: DEFINER-функция без REVOKE FROM PUBLIC роняет up"
C17a="$(commit_with "093_e2e_definer_leak.sql" $'CREATE FUNCTION e2e_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS \'SELECT 1\';\n')"
rc=0; out="$(migrate "$C17a" up 2>&1)" || rc=$?
[ "$rc" -ne 0 ] && pass "up с утёкшей DEFINER-функцией → non-zero" || fail "exit $rc (want non-zero)"
grep -q 'e2e_definer()' <<< "$out" && pass "сообщение называет функцию" || fail "в выводе нет e2e_definer(): $(tail -3 <<< "$out")"
held="$(tpsql -c "SELECT count(*) FROM migrate_lock WHERE id=1")"
[ "$held" = "0" ] && pass "лок снят после провала пост-условия" || fail "lock rows=$held"

C17b="$(commit_with "094_e2e_definer_fix.sql" $'REVOKE ALL ON FUNCTION e2e_definer() FROM PUBLIC;\nALTER FUNCTION e2e_definer() SET search_path = pg_catalog, public, pg_temp;\n')"
rc=0; migrate "$C17b" up >/dev/null 2>&1 || rc=$?
[ "$rc" -eq 0 ] && pass "после REVOKE + search_path up проходит" || fail "fix up exit $rc"

echo ""
info "summary: pass=$PASS fail=$FAIL"
