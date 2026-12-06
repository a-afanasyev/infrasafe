#!/usr/bin/env bash
# InfraSafe production database backup — designed for cron / systemd-timer.
#
# Quiet-by-default (no colors, no progress chatter) so cron mail stays
# signal-only. Exits 0 on success, non-zero with a stderr message on
# failure — so the cron MAILTO / OnFailure handler fires.
#
# Behaviors:
#   1. pg_dump --clean --if-exists --no-owner the InfraSafe DB, WITH grants
#      (infrasafe_runtime's table/sequence/function rights and the default
#      privileges of 017 are part of the schema — a dump without them restores
#      into a database the app cannot read). → infrasafe_<ts>.sql.gz
#   2. pg_dumpall --globals-only next to it (roles, their attributes and
#      passwords, memberships) → infrasafe-globals_<ts>.sql.gz. The name does
#      not match `infrasafe_*.sql.gz`, so anything that picks "the latest dump"
#      by that pattern keeps getting the database dump.
#   3. gzip -9; a dump without pg_dump's own completion marker is rejected —
#      a truncated or empty file never replaces a good one.
#   4. (optional) Upload both to an off-host destination (S3 via aws-cli, or scp).
#   5. Apply retention — delete local dumps older than RETENTION_DAYS.
#
# Two connection modes:
#   POSTGRES_CONTAINER set (production — the host has no pg_dump): `docker exec`
#     into that container and dump over its LOCAL socket as the container's
#     bootstrap superuser (its POSTGRES_USER — the schema owner). No password
#     is involved; DB_USER / PGPASSWORD are not needed and are ignored. [Q-30]
#     Previously this mode dumped as DB_USER: with the runtime role that is a
#     dump the runtime role can see, not the database.
#   otherwise: direct TCP connection with DB_HOST/DB_PORT/DB_USER/PGPASSWORD.
#     DB_USER must be a superuser (pg_dumpall reads pg_authid).
#
# Env (defaults shown):
#   DB_NAME           default: infrasafe
#   DB_HOST           default: postgres (direct mode only)
#   DB_PORT           default: 5432     (direct mode only)
#   DB_USER           required in direct mode — do NOT hardcode ([P1-V5])
#   PGPASSWORD        required in direct mode — exported, never echoed
#
# Optional:
#   BACKUP_LOCAL_DIR  default: /var/backups/infrasafe (created on each run)
#   RETENTION_DAYS    default: 30
#   S3_BUCKET         e.g. "s3://infrasafe-backups". If set → uploads
#                     via `aws s3 cp` (requires aws-cli pre-configured).
#   SCP_TARGET        e.g. "backup-host:/var/backups/infrasafe". Alt
#                     to S3; uses `scp` (requires key-based ssh).
#   POSTGRES_CONTAINER  If set → container mode (see above).
#   BACKUP_LOCKFILE   default: /tmp/infrasafe-backup.lock
#
# Exit codes:
#   0  success
#   1  config error (missing required env, invalid DB_NAME, no flock)
#   2  pg_dump failure or incomplete dump (nothing written); or pg_dumpall
#      failure — then the database dump is still kept, uploaded and retained,
#      and the run exits 2 at the very end
#   3  gzip failure
#   4  off-host upload failure (local dump is preserved)
#   5  retention sweep failure (non-fatal — logged, exit 0 still)

set -euo pipefail

# [Sprint 0.1 / LOW-2] Force mode 600 on all files created by this script.
# pg_dump's gzip > "$tmp" redirection inherits the shell umask, which on
# most Linux systems is 022 (644 = world-readable). A dump file contains
# bcrypt password hashes and encrypted TOTP secrets — restrict to owner.
umask 0077

# [Sprint 0.1 / LOW-3] Concurrency guard: prevent parallel cron runs when
# a slow upload overlaps the next scheduled tick. Without the lock, two
# pg_dump processes hammer the DB and may interleave their S3 uploads.
# Exits 0 (not an error) if another instance holds the lock — cron should
# stay quiet in that case.
_LOCKFILE="${BACKUP_LOCKFILE:-/tmp/infrasafe-backup.lock}"
# Без flock проверка ниже читала бы «команда не найдена» как «замок занят» и
# тихо выходила с 0 — ни одного бэкапа и ни одного письма.
command -v flock >/dev/null 2>&1 || { echo "backup-cron: flock not found (util-linux) — refusing to run unguarded" >&2; exit 1; }
exec 9>"$_LOCKFILE"
if ! flock -n 9; then
    printf '%s backup-cron[%d]: another backup is running (lock held on %s); exiting.\n' \
        "$(date -Iseconds)" "$$" "$_LOCKFILE" >&2
    exit 0
fi

# ---- Config ----------------------------------------------------------------

: "${DB_HOST:=postgres}"
: "${DB_PORT:=5432}"
: "${DB_NAME:=infrasafe}"
: "${BACKUP_LOCAL_DIR:=/var/backups/infrasafe}"
: "${RETENTION_DAYS:=30}"
: "${S3_BUCKET:=}"
: "${SCP_TARGET:=}"
: "${POSTGRES_CONTAINER:=}"

# Имя базы уходит в argv pg_dump; тот же шаблон, что у backup-database.sh.
if ! [[ "$DB_NAME" =~ ^[A-Za-z0-9_]+$ ]]; then
    echo "backup-cron: invalid DB_NAME (want ^[A-Za-z0-9_]+\$)" >&2
    exit 1
fi

if [[ -z "$POSTGRES_CONTAINER" ]]; then
    : "${DB_USER:?DB_USER is required — refusing to fall back to a hardcoded value}"
    : "${PGPASSWORD:?PGPASSWORD is required — pass via env, not on the command line}"
    # Прямой pg_dump берёт пароль из окружения этого процесса.
    export PGPASSWORD
fi

# Logging — single canonical sink so cron MAILTO captures everything.
log() {
    printf '%s backup-cron[%d]: %s\n' "$(date -Iseconds)" "$$" "$*" >&2
}

# ---- Backup ----------------------------------------------------------------

mkdir -p "$BACKUP_LOCAL_DIR"
chmod 700 "$BACKUP_LOCAL_DIR"

timestamp=$(date +%Y%m%dT%H%M%SZ -u)
out="$BACKUP_LOCAL_DIR/infrasafe_${timestamp}.sql.gz"
globals_out="$BACKUP_LOCAL_DIR/infrasafe-globals_${timestamp}.sql.gz"

# pg_client <tool> <args...> — run a PostgreSQL client tool in the configured mode.
if [[ -n "$POSTGRES_CONTAINER" ]]; then
    # [Q-30] Роль — суперпользователь, которым контейнер инициализировал базу
    # (его POSTGRES_USER, владелец схемы), по локальному сокету: пароль не нужен
    # и никуда не передаётся (ни в argv, ни в окружение docker exec).
    if ! PG_ROLE="$(docker exec "$POSTGRES_CONTAINER" printenv POSTGRES_USER)" || [[ -z "$PG_ROLE" ]]; then
        log "ERROR: cannot read POSTGRES_USER of container ${POSTGRES_CONTAINER} (is it running?)"
        exit 2
    fi
    pg_client() { local tool="$1"; shift; docker exec "$POSTGRES_CONTAINER" "$tool" --username="$PG_ROLE" "$@"; }
else
    PG_ROLE="$DB_USER"
    pg_client() { local tool="$1"; shift; "$tool" --host="$DB_HOST" --port="$DB_PORT" --username="$PG_ROLE" "$@"; }
fi

# dump_to <final-path> <completion-marker> <tool> <args...> — dump through gzip
# into <final>.partial and rename only a complete dump. Returns 1 (and leaves no
# file) on any failure; the caller turns that into exit 2 — a backup job that
# "succeeds" with an empty or truncated file is worse than one that fails.
dump_to() {
    local final="$1" marker="$2" tmp="$1.partial"; shift 2
    if ! pg_client "$@" | gzip -9 > "$tmp"; then
        log "ERROR: $1 failed (role ${PG_ROLE}) — no file written"
        rm -f "$tmp"; return 1
    fi
    if [[ "$(gzip -dc "$tmp" | tail -n 5)" != *"$marker"* ]]; then
        log "ERROR: $1 output is incomplete (no '${marker}' marker) — refusing to finalize"
        rm -f "$tmp"; return 1
    fi
    mv "$tmp" "$final"
}

log "Starting pg_dump as ${PG_ROLE} → ${out}"
dump_to "$out" 'PostgreSQL database dump complete' \
    pg_dump --dbname="$DB_NAME" --clean --if-exists --no-owner || exit 2
upload_files=("$out")
# Роли — после дампа базы и НЕ смертельно до конца прогона: дамп базы годен и
# без них (роли создаёт init), поэтому он всё равно уезжает off-host и
# retention отрабатывает; провал отражается итоговым кодом 2.
final_rc=0
if dump_to "$globals_out" 'PostgreSQL database cluster dump complete' pg_dumpall --globals-only; then
    upload_files=("$globals_out" "$out")
    log "Local dump finalized: $(du -h "$out" | cut -f1) (+ globals $(du -h "$globals_out" | cut -f1))"
else
    final_rc=2
    log "Local dump finalized: $(du -h "$out" | cut -f1) — WITHOUT globals, run will exit 2"
fi

# ---- Off-host upload -------------------------------------------------------

uploaded=false

if [[ -n "$S3_BUCKET" ]]; then
    log "Uploading to ${S3_BUCKET}"
    s3_ok=true
    for f in "${upload_files[@]}"; do
        aws s3 cp "$f" "${S3_BUCKET}/" --only-show-errors || { s3_ok=false; break; }
    done
    if $s3_ok; then
        uploaded=true
        log "S3 upload OK"
    else
        log "ERROR: S3 upload failed — local copy retained at ${out}"
        exit 4
    fi
fi

if [[ -n "$SCP_TARGET" ]]; then
    log "Uploading via scp to ${SCP_TARGET}"
    if scp -q -o BatchMode=yes "${upload_files[@]}" "${SCP_TARGET}/"; then
        uploaded=true
        log "scp upload OK"
    else
        log "ERROR: scp upload failed — local copy retained at ${out}"
        exit 4
    fi
fi

if ! $uploaded; then
    log "WARNING: no off-host destination configured (set S3_BUCKET or SCP_TARGET) — backup is local-only"
fi

# ---- Retention -------------------------------------------------------------

if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$RETENTION_DAYS" -gt 0 ]]; then
    log "Pruning local backups older than ${RETENTION_DAYS} days"
    # *.partial — остатки прогона, убитого посреди дампа (SIGKILL/OOM, trap не сработал).
    if ! find "$BACKUP_LOCAL_DIR" -maxdepth 1 \( -name 'infrasafe_*.sql.gz' -o -name 'infrasafe-globals_*.sql.gz' \
            -o -name 'infrasafe_*.sql.gz.partial' -o -name 'infrasafe-globals_*.sql.gz.partial' \) \
            -type f -mtime "+${RETENTION_DAYS}" -delete; then
        log "WARNING: retention sweep returned non-zero — review manually"
        # Don't fail the run on retention errors; the backup itself is fine.
    fi
fi

if [[ "$final_rc" -ne 0 ]]; then
    log "ERROR: backup finished WITHOUT the globals file (database dump kept, uploaded and retained) — exit ${final_rc}"
    exit "$final_rc"
fi
log "Backup complete"
exit 0
