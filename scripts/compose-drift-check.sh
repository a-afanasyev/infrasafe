#!/usr/bin/env bash
#
# compose-drift-check.sh — [B-016] deploy-host drift detector
#
# Read-only diagnostic. Compares the DECLARED docker-compose stack against the
# RUNTIME reality on the host where the stack actually runs. Catches two classes
# of drift that bit us in prod:
#   A) network drift   — a declared service attached to a different set of
#                        networks than it declares (B-010/B-011: app silently
#                        joined uk-network → auth-fail on the wrong postgres).
#   B) publish drift   — ANY container on the host publishing a port on
#                        0.0.0.0/:: that is NOT in the public whitelist
#                        (P-PENTEST-1/-4: app/frontend AND the separate UK-stack
#                        containers exposed plaintext to the internet).
#   C) image drift     — container runs another image than the compose pins.
#   D) config drift    — container was created from an older service config
#                        (cap_drop, mounts, command, env_file, ...).
#
# Usage:
#   bash scripts/compose-drift-check.sh [compose-file]
#   COMPOSE_FILE=docker-compose.unified.yml bash scripts/compose-drift-check.sh
#   ALLOWED_PUBLIC_PORTS="80 443 8443" bash scripts/compose-drift-check.sh
#
# Exit code: 0 = clean, 1 = drift found, 2 = usage/precondition error.
# NOTE: must run on the deploy HOST (needs the running containers). Not a CI check.
#
set -euo pipefail

trap 'echo "[drift-check] FAIL at line $LINENO: $BASH_COMMAND" >&2' ERR

log()  { printf '[drift-check %s] %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '[drift-check WARN] %s\n' "$*" >&2; }
die()  { printf '[drift-check FATAL] %s\n' "$*" >&2; exit 2; }

# Источник bind-mount: ok | missing | unknown. «unknown» — каталог закрыт для
# пользователя деплоя (сертификаты под /etc/letsencrypt — 700 root): [ ! -e ]
# там говорит о доступе, а не о файле, и тревога была бы ложной.
classify_bind_source() {
  if [ -e "$1" ]; then echo ok
  elif [ -x "$(dirname "$1")" ]; then echo missing
  else echo unknown
  fi
}

COMPOSE_FILE="${1:-${COMPOSE_FILE:-docker-compose.unified.yml}}"
# [аудит 05.11.2026] Площадка может собираться из нескольких файлов (profk:
# unified + overlay). COMPOSE_FILES="a.yml b.yml" → -f a.yml -f b.yml; по
# умолчанию — один COMPOSE_FILE, поведение прежнее.
COMPOSE_FILES="${COMPOSE_FILES:-$COMPOSE_FILE}"
COMPOSE_F=()
for f in $COMPOSE_FILES; do COMPOSE_F+=(-f "$f"); done
# Ports allowed to be published on 0.0.0.0/:: (public edge only — WireGuard
# 51820 retired, аудит 28.11.2026 Q-31). Everything else MUST bind 127.0.0.1.
# Override with ALLOWED_PUBLIC_PORTS="80 443 ...".
ALLOWED_PUBLIC_PORTS="${ALLOWED_PUBLIC_PORTS:-80 443}"

command -v docker  >/dev/null 2>&1 || die "docker not found"
command -v python3 >/dev/null 2>&1 || die "python3 not found"
[ -f "$COMPOSE_FILE" ] || die "compose file not found: $COMPOSE_FILE"

drift=0

# ---------------------------------------------------------------------------
# Check A — network drift (declared vs runtime, per declared service)
#
# Both sides are compared on REAL Docker network names. The rendered compose
# config carries the canonical real name for every network under top-level
# `networks.<key>.name` (external nets keep their explicit name; project nets
# default to "<project>_<key>"). Runtime `NetworkSettings.Networks` keys are
# already real names. We resolve declared keys → real names via the rendered
# config so logical (leaflet-network) and runtime (infrasafe_leaflet-network)
# never produce a false positive.
#
# Container → service mapping is STRICTLY via the com.docker.compose.service
# label (infrasafe-app-1 != app). A running container whose service is not in
# the compose is reported informationally (?) and does NOT fail the run.
# ---------------------------------------------------------------------------
log "Check A: network drift (compose '$COMPOSE_FILE' vs runtime)"

# Rendered config → project name + "service<TAB>realNet1,realNet2,..." per service.
config_json="$(docker compose "${COMPOSE_F[@]}" config --format json 2>/dev/null)" \
  || die "could not render '$COMPOSE_FILE' (docker compose config failed)"
# A transient daemon hiccup can return empty stdout with exit 0; fail cleanly
# rather than feeding empty input to the JSON parser below (ugly traceback).
[ -n "$config_json" ] || die "rendered config was empty — re-run on the deploy host"

PROJECT="$(printf '%s' "$config_json" | python3 -c 'import sys,json; print((json.load(sys.stdin).get("name") or ""))')"
[ -n "$PROJECT" ] || PROJECT="${PROJECT:-infrasafe}"

declared_map="$(
  printf '%s' "$config_json" | python3 -c '
import sys, json
d = json.load(sys.stdin)
project = d.get("name") or ""
topnets = d.get("networks") or {}
def real(key):
    n = topnets.get(key) or {}
    return n.get("name") or ((project + "_" + key) if project else key)
for svc, body in (d.get("services") or {}).items():
    nets = body.get("networks") or {}
    keys = list(nets.keys()) if isinstance(nets, dict) else list(nets)
    reals = sorted(real(k) for k in keys)
    print(svc + "\t" + ",".join(reals))
'
)"

declared_svcs="$(printf '%s\n' "$declared_map" | cut -f1)"
seen_svcs=""

while IFS=$'\t' read -r name svc; do
  [ -n "${name:-}" ] || continue
  # Strict label mapping — no name-derivation fallback.
  if [ -z "${svc:-}" ]; then
    printf '  ? %s: no com.docker.compose.service label — cannot map to a service\n' "$name"
    continue
  fi
  if ! printf '%s\n' "$declared_svcs" | grep -qxF "$svc"; then
    printf '  ? %s (%s): running but service not declared in %s (optional/other stack)\n' "$svc" "$name" "$COMPOSE_FILE"
    continue
  fi
  seen_svcs="$seen_svcs $svc"
  # Runtime real network names: one per line; drop empties (trailing newline
  # from the Go-template range), sort, csv. (Fixes the rev-1 leading-comma bug.)
  # `|| true`: a container with zero networks (mid-restart / detached) makes the
  # grep return 1 on all-empty input, which under `set -e`+pipefail would abort
  # the whole run before Check B — we want an empty rnets (→ reported as drift).
  rnets="$(
    docker inspect "$name" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' 2>/dev/null \
    | grep -v '^[[:space:]]*$' | sort | paste -sd, - || true
  )"
  dnets="$(printf '%s\n' "$declared_map" | awk -F'\t' -v s="$svc" '$1==s {print $2}')"
  if [ "$dnets" = "$rnets" ]; then
    printf '  ✓ %s (%s): [%s]\n' "$svc" "$name" "$rnets"
  else
    printf '  ✗ %s (%s): declared=[%s] runtime=[%s]\n' "$svc" "$name" "$dnets" "$rnets"
    drift=1
  fi
done < <(docker ps --filter "label=com.docker.compose.project=$PROJECT" \
           --format '{{.Names}}'$'\t''{{.Label "com.docker.compose.service"}}')

# Declared services with no running container (optional/profile/stopped) — info only.
while read -r svc; do
  [ -n "$svc" ] || continue
  case " $seen_svcs " in
    *" $svc "*) : ;;
    *) printf '  · %s: declared but no running container (optional/stopped)\n' "$svc" ;;
  esac
done <<< "$declared_svcs"

# ---------------------------------------------------------------------------
# Check B — publish drift (HOST-WIDE: every container, not just this project)
#
# P-PENTEST-4 lived in the *UK* stack (a different compose project). A
# project-scoped scan is blind to it, so this pass deliberately drops the
# project filter and inspects every running container on the host.
# Cross-ref: hardening.sh Phase K uses `ss -tln` for the same intent at the OS level.
# ---------------------------------------------------------------------------
log "Check B: public-publish drift HOST-WIDE (allowed public ports: $ALLOWED_PUBLIC_PORTS)"

b_drift=0
# Iterate in the MAIN shell via process substitution so b_drift mutations stick
# (a pipe-fed while runs in a subshell) and we avoid nesting a `case` with the
# [::] glob inside a command substitution (which mis-parses in some bash builds).
# Ports is a comma-separated list; only segments on a public bind (0.0.0.0: or
# [::]:) are internet-facing — loopback (127.0.0.1:) and bare container ports
# ("6379/tcp") are fine. Host port = text after the LAST ':' of the bind side
# (before '->'): handles "0.0.0.0:80->.." and "[::]:80->..".
b_seen=" "   # dedup key "name:hostport" — IPv4 and IPv6 rows are the same publish
while IFS='|' read -r name ports; do
  [ -n "${name:-}" ] || continue
  ports="${ports// /}"        # strip spaces
  ports="${ports//,/ }"       # commas -> spaces so the default-IFS split works
  set -f                      # no pathname expansion on the unquoted $ports
  for seg in $ports; do
    case "$seg" in
      0.0.0.0:*|\[::\]:*)
        hostport="${seg%%->*}"; hostport="${hostport##*:}"
        ok=0
        for p in $ALLOWED_PUBLIC_PORTS; do [ "$hostport" = "$p" ] && { ok=1; break; }; done
        [ "$ok" -eq 1 ] && continue
        case "$b_seen" in *" ${name}:${hostport} "*) continue ;; esac
        b_seen="${b_seen}${name}:${hostport} "
        printf '  ✗ %s publishes :%s on a public interface — should bind 127.0.0.1\n' "$name" "$hostport"
        b_drift=1
        ;;
    esac
  done
  set +f
done < <(docker ps --format '{{.Names}}|{{.Ports}}')

if [ "$b_drift" -eq 0 ]; then
  log "Check B: clean — only whitelisted ports are public host-wide"
else
  drift=1
fi

# ---------------------------------------------------------------------------
# Check C — image drift (declared image vs the image the container RUNS)
#
# [аудит 05.11.2026, H-1] Compose-бамп образов (PR 11.10: postgis 15-3.5, redis
# 7.4 по digest) сам по себе ничего не меняет: update-production.sh пересоздаёт
# только app, и обе площадки месяц работали на postgis 15-3.3 (PostgreSQL 15.4,
# образ 2023 года) при «закреплённом» 15-3.5. Сравниваем immutable image ID
# запущенного контейнера с ID образа, объявленного в конфиге, — по сервису
# через compose-label. Если объявленный образ ещё не скачан на хост, это тоже
# дрейф: пин есть, а на хосте его нет.
# ---------------------------------------------------------------------------
log "Check C: image drift (declared image vs running container image)"

c_drift=0
while IFS=$'\t' read -r svc image; do
  [ -n "${svc:-}" ] && [ -n "${image:-}" ] || continue
  cname="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" \
             --filter "label=com.docker.compose.service=$svc" --format '{{.Names}}' | head -1)"
  [ -n "$cname" ] || continue   # не запущен — уже отмечен в Check A как «·»
  running_id="$(docker inspect "$cname" --format '{{.Image}}' 2>/dev/null || true)"
  declared_id="$(docker image inspect "$image" --format '{{.Id}}' 2>/dev/null || true)"
  if [ -z "$declared_id" ]; then
    printf '  ✗ %s (%s): declared image %s is not present on this host (never pulled?)\n' "$svc" "$cname" "$image"
    c_drift=1
  elif [ "$running_id" != "$declared_id" ]; then
    printf '  ✗ %s (%s): IMAGE DRIFT running=%s declared=%s (%s) → docker compose %s up -d --no-deps %s\n' \
      "$svc" "$cname" "${running_id#sha256:}" "${declared_id#sha256:}" "$image" "${COMPOSE_F[*]}" "$svc"
    c_drift=1
  else
    printf '  ✓ %s (%s): %s\n' "$svc" "$cname" "$image"
  fi
done < <(printf '%s' "$config_json" | python3 -c '
import sys, json
d = json.load(sys.stdin)
for svc, body in (d.get("services") or {}).items():
    img = body.get("image")
    if img:
        print(svc + "\t" + img)
')

if [ "$c_drift" -eq 0 ]; then
  log "Check C: clean — every running container uses its declared image"
else
  drift=1
fi

# ---------------------------------------------------------------------------
# Check D — config drift (declared service config vs the config the container
# was CREATED from)
#
# [аудит 28.11.2026, Q-13] A–C не видят cap_drop / security_opt, монтирований,
# command, env_file и environment. update-production.sh пересоздаёт только app,
# поэтому hardening nginx/redis/postgres (S-PERIM-10) и разделение .env.db
# (A12-17) действуют лишь после ручного пересоздания — и до этого контейнер
# выглядит здоровым. Compose при `up` пишет хэш конфигурации сервиса в метку
# com.docker.compose.config-hash; `config --hash` считает его тем же кодом.
# Хэш зависит от набора -f и от окружения (.env), поэтому команда собирается
# из тех же COMPOSE_FILES, что передаёт деплой, и запускается из того же
# каталога. Образ сравнивает Check C; хэш смену digest в теге не ловит.
# ---------------------------------------------------------------------------
log "Check D: config drift (declared service config vs running container)"

hashes="$(docker compose "${COMPOSE_F[@]}" config --hash '*' 2>/dev/null)" \
  || die "could not compute config hashes (docker compose config --hash failed)"

d_drift=0
while read -r svc declared_hash; do
  [ -n "${svc:-}" ] && [ -n "${declared_hash:-}" ] || continue
  cname="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" \
             --filter "label=com.docker.compose.service=$svc" --format '{{.Names}}' | head -1)"
  [ -n "$cname" ] || continue   # не запущен — уже отмечен в Check A как «·»
  running_hash="$(docker inspect "$cname" --format '{{index .Config.Labels "com.docker.compose.config-hash"}}' 2>/dev/null || true)"
  if [ "$running_hash" = "$declared_hash" ]; then
    printf '  ✓ %s (%s): config matches\n' "$svc" "$cname"
  else
    printf '  ✗ %s (%s): CONFIG DRIFT — created from an older compose config (hardening/mounts/command/env may not apply) → docker compose %s up -d --no-deps %s\n' \
      "$svc" "$cname" "${COMPOSE_F[*]}" "$svc"
    d_drift=1
  fi
  # [N-02] Bind-mount, чей источник исчез с хоста (файл удалён git pull'ом):
  # контейнер работает, но следующий старт — ребут, обновление docker, падение
  # с restart: unless-stopped — отказывает («not a directory»), а dockerd
  # создаёт на месте файла пустой каталог. Чинится тем же пересозданием.
  missing=""; unknown=""
  while IFS= read -r src; do
    [ -n "$src" ] || continue
    case "$(classify_bind_source "$src")" in
      missing) missing="$missing $src" ;;
      unknown) unknown="$unknown $src" ;;
    esac
  done < <(docker inspect "$cname" --format '{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source}}{{end}}{{end}}' 2>/dev/null || true)
  if [ -n "$unknown" ]; then
    printf '  ? %s (%s): bind source not readable by this user, not checked:%s\n' "$svc" "$cname" "$unknown"
  fi
  if [ -n "$missing" ]; then
    printf '  ✗ %s (%s): BIND SOURCE MISSING:%s — the NEXT restart of this container will fail; recreate it now (after a backup) → docker compose %s up -d --no-deps %s\n' \
      "$svc" "$cname" "$missing" "${COMPOSE_F[*]}" "$svc"
    d_drift=1
  fi
done <<< "$hashes"

if [ "$d_drift" -eq 0 ]; then
  log "Check D: clean — every running container matches its declared config"
else
  drift=1
fi

# ---------------------------------------------------------------------------
log "----------------------------------------"
if [ "$drift" -eq 0 ]; then
  log "RESULT: no drift ✓"
  exit 0
fi
warn "RESULT: drift detected — review the ✗ lines above (? / · lines are informational)"
exit 1
