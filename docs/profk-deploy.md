# profk.uz — deploy runbook (dedicated prod, first client)

`profk.uz` (`95.46.96.224`) is a **from-scratch dedicated prod** for the first client, with the
**UK stack co-located** on the same host (their containers in `uk-network`, "variant A"). This doc
captures the profk-specific config committed here plus the operator steps that are NOT in git
(secrets stay on the host).

Deployed 2026-07-07 from `main`. Initial bring-up was host-build; **GHCR pull-mode via
`update-production.sh` (`DEPLOY_ENV=prod`) is the target flow** — see "Future updates to profk"
below for the one-time cutover (host-build remains the break-glass path).

## In-git artifacts (this repo)
- **`docker-compose.profk.yml`** — override layered on the prod base:
  ```
  docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml <cmd>
  ```
  - `postgres`: no override since N-02 — the base compose itself bootstraps a fresh volume from
    `database/init/` (01, 03-09 bake migrations 003-017, 99 self-declares them in
    `schema_migrations`; the demo seed `02_seed_data.sql` is NOT mounted); `migrate up` then
    applies 018+. Until N-02 this overlay swapped the legacy `database.sql` for a hand-made
    concatenation `.deploy/profk-initdb.sql` — same resulting schema (checked with
    `scripts/schema-fingerprint.sh`), plus the demo data. **One-time at the N-02 rollout:**
    the running postgres container still mounts `.deploy/profk-initdb.sql` — do NOT delete that
    file until postgres is recreated (`up -d --no-deps postgres`, after a backup, in the same
    window as the update; Check D flags postgres config drift until then). See
    `docs/PRODUCTION-DEPLOYMENT.md`, «Разовый шаг выкатки N-02».
  - `nginx`: points `command` + `healthcheck` at `nginx.profk.conf` and mounts the host
    `/etc/letsencrypt/{live,archive}/profk.uz` lineage **directories** at the same paths; `nginx.profk.conf` reads
    `/etc/letsencrypt/live/profk.uz/*.pem` (Q-12 — see "Certificate renewal" below).
- **`nginx-config/nginx.profk.conf`** — fork of `nginx.production.conf`: `server_name` + CORS map +
  CSP → `profk.uz` (dropped the `aisolutions` SAN alias); `/uk/*` routing + HMAC unchanged. The
  **root `location = /` returns a 302 to `https://profk.uz/uk/home`** (client sees the UK home
  page — was `/uk/resident-board` until 2026-10-12; `/uk`, `/api`, `/admin.html` still work directly). Revert = restore the root block
  to `root /srv/frontend-html; try_files /index.html =404;` + `nginx -s reload`.

## Operator steps (NOT in git — secrets / host-only)
1. **VM**: Debian 12, Docker CE + Compose v2, SSH hardened (key-only, port 32323, root/password off,
   ufw 32323/80/443, fail2ban with the office IP in `ignoreip`).
2. **DNS**: `A profk.uz → 95.46.96.224`.
3. **Repo**: cloned to `/opt/infrasafe` (owned by `infrasafe`).
4. **`.env.prod`** (gitignored): copied from the current prod, then domain fields retargeted —
   `CORS_ORIGINS=https://profk.uz`, `UK_API_URL=https://profk.uz/uk`, `UK_API_ALLOWED_HOSTS=profk.uz`.
   `.env → .env.prod` symlink (SEC-15).
4a. **`.env.db`** (gitignored, audit #12 A12-17): `cp .env.db.example .env.db && chmod 600 .env.db`,
   set `POSTGRES_PASSWORD` (bootstrap superuser `infrasafe_app`). Only the postgres container reads
   this file; `.env.prod` must NOT contain `POSTGRES_PASSWORD` — the app runs as `infrasafe_runtime`.
5. **`redis-config/redis.conf`** (gitignored): `cp redis.conf.example redis.conf` + `requirepass` =
   the password already in `REDIS_URL` (see `redis-config/README.md`).
6. *(No init bundle to generate since N-02 — the base compose mounts `database/init/` itself,
   without the demo seed. The dev-only admin lives in `database/dev-seed/` and never reaches a
   production volume. The first admin is created after bootstrap with `src/cli/create-admin.js`,
   see step 9a.)*
7. **External networks** (base declares them `external: true`):
   ```
   docker network create infrasafe_infrasafe-network
   docker network create uk-network
   ```
8. **Bootstrap the DB**:
   ```
   docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml up -d postgres
   ```
   then apply pending migrations (host has no node → node image = the app image):
   ```
   MIGRATE_TARGET_COMMIT=$(git rev-parse HEAD) MIGRATE_COMPOSE_FILE=docker-compose.unified.yml \
   MIGRATE_PG_USER=infrasafe_app MIGRATE_NODE_IMAGE=infrasafe-app:latest MIGRATE_NODE_MODE=image \
     bash scripts/migrate.sh up
   ```
   (build the app image first: `docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml build app`)
9. **Runtime role LOGIN password** (`09_runtime_role.sql` creates `infrasafe_runtime` NOLOGIN) —
   set it to the `.env` `DB_PASSWORD` (operator, reads from `.env`, value never typed):
   ```
   PW=$(grep '^DB_PASSWORD=' .env.prod | cut -d= -f2-)
   docker exec infrasafe-postgres-1 psql -U infrasafe_app -d infrasafe \
     -c "ALTER ROLE infrasafe_runtime LOGIN PASSWORD '$PW'"; unset PW
   ```
9a. **First admin** (the init files create no users):
   ```
   docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml exec \
     -e ADMIN_PASSWORD='<strong password>' app node src/cli/create-admin.js <username> <email>
   ```
   Run it after step 10 has started `app`. It prints a one-time 2FA enrollment token (24 h, S-AUTH-6):
   log in, enter the token on the 2FA setup step, change the password. Expired/lost token →
   `app node src/cli/issue-2fa-enrollment.js <username>`.
10. **App + edge**: `up -d redis app`; extract dist (`scripts/rebuild-frontend.sh prepare && publish`);
    `certbot certonly --standalone -d profk.uz` (then switch renewal to **webroot** — authenticator +
    `webroot_path=/opt/infrasafe/certbot-webroot`, which nginx serves at `/.well-known/acme-challenge/`);
    `up -d nginx`. Verify: `https://profk.uz/health`, byte-verify bundles
    (`VERIFY_URL_BASE=https://profk.uz bash scripts/rebuild-frontend.sh verify`).
11. **Post-go-live**: only for a volume bootstrapped before N-02 with the demo seed — purge demo data (`TRUNCATE buildings, controllers, metrics,
    infrastructure_alerts, transformers, cold_water_sources, heat_sources, users, logs,
    token_blacklist RESTART IDENTITY CASCADE;` + `REFRESH MATERIALIZED VIEW mv_transformer_load_realtime;`
    — keeps `alert_rules`/`integration_config`), then create the real admin:
    `docker exec -it infrasafe-app-1 node src/cli/create-admin.js <user> <email>` (muted password prompt).

## Certificate renewal (Q-12, 2026-11-28)
Until 2026-11-28 the overlay bind-mounted the three `live/profk.uz/*.pem` symlinks as single files.
Docker resolves a file mount once, at container start, and pins `archive/profk.uz/…N.pem`; after
`certbot renew` writes `…N+1.pem` and repoints the symlink, `nginx -s reload` keeps serving the OLD
certificate until the container is recreated. Now only the profk.uz lineage directories (`live/profk.uz`, `archive/profk.uz`) are mounted, at
the same paths, so a reload is enough: certbot adds `…N+1.pem` and repoints the links INSIDE those
directories (checked with the real nginx image: renewal + `nginx -s reload`, RestartCount 0). Other
lineages' keys, `accounts/` and `renewal/` stay outside the container.

### One-time switch (operator, profk) — #351 alone, before any other PR of the batch
The switch RECREATES the nginx container: a few seconds of downtime for profk.uz, assets.profk.uz
AND the UK panel `/uk/*`. Hard rules:
- **#351 is merged and rolled out before any other PR of the 28.11 batch**, and the host is moved to
  **#351's merge commit**, never to the `main` tip (`git pull` would bring whatever else is merged:
  static dirs go live at pull, nginx changes ride the recreate, and the next `update-production.sh`
  sees HEAD == TARGET and skips Step 6b and the runner-change guard).
- **No `update-production.sh` on profk between the merge of #351 and the end of this procedure.**
  Its Step 6b runs `nginx -t` inside the OLD container, which has no `/etc/letsencrypt`, fails and
  rolls the app back.
- Updating the tree and recreating the container happen in ONE command line (step 3): in between,
  the running container's healthcheck fails, and any `docker restart`, daemon restart or reboot
  would leave nginx down.

**0. Record the starting point** (all commands in one shell, from `/opt/infrasafe`):
```
cd /opt/infrasafe
git fetch origin main
MERGE=$(git log origin/main --first-parent --format=%H -1 --grep='^Merge pull request #351 ')
git log -1 --oneline "$MERGE"            # must read "Merge pull request #351 from …/fix/profk-cert-mount"
PREV=$(git rev-parse HEAD); echo "$PREV $MERGE" | tee ~/q12-commits   # PREV = rollback target
git status --porcelain --untracked-files=no                          # must print nothing
[ "$PREV" = "$(git rev-parse "$MERGE^1")" ] && echo DELTA-IS-351-ONLY || echo HOST-BEHIND
git diff --name-only "$PREV" "$MERGE"
```
`HOST-BEHIND` means profk lags `main` before #351 — the delta would carry other PRs. First deploy
exactly that point the usual way, then start again from step 0:
`DEPLOY_TARGET_COMMIT=$(git rev-parse "$MERGE^1") ./update-production.sh </dev/null`.
With `DELTA-IS-351-ONLY` the file list is exactly: `docker-compose.profk.yml`, `docs/BACKLOG.md`,
`docs/audit/2026-11-28-audit.md`, `docs/profk-deploy.md`, `nginx-config/nginx.profk.conf`,
`tests/jest/unit/profkCertMount.test.js`.

**1. Preflight on the host — BEFORE touching the tree:**
```
sudo ls -l /etc/letsencrypt/live/                     # lineage must be named exactly profk.uz
sudo ls -l /etc/letsencrypt/live/profk.uz/
sudo readlink -f /etc/letsencrypt/live/profk.uz/fullchain.pem /etc/letsencrypt/live/profk.uz/privkey.pem
sudo certbot certificates                             # profk.uz: Domains incl. assets.profk.uz, Expiry, paths
sudo grep -E 'hook|authenticator|webroot' /etc/letsencrypt/renewal/profk.uz.conf
sudo ls -l /etc/letsencrypt/renewal-hooks/pre/ /etc/letsencrypt/renewal-hooks/deploy/ /etc/letsencrypt/renewal-hooks/post/
systemctl list-timers --all | grep -i certbot; ls /etc/cron.d/ | grep -i certbot
```
- Both `readlink -f` results must start with `/etc/letsencrypt/archive/profk.uz/`. The links are
  normally relative (`../../archive/profk.uz/fullchain1.pem`); absolute links into
  `/etc/letsencrypt/archive/profk.uz/` work too (same paths inside the container).
- If the lineage serving profk.uz is named otherwise (`profk.uz-0001`, …) or a link resolves
  outside `archive/profk.uz/` — **STOP**: the mounts and the four `ssl_certificate*` paths must be
  changed in the repo first. Do not create a `profk.uz` directory by hand; docker would also create
  an empty one for a missing mount source, and nginx would not start.
- `authenticator = webroot` + `webroot_path = /opt/infrasafe/certbot-webroot` is what renewal must
  use. `standalone` cannot bind :80 while nginx runs — switch it to webroot before 03.12.
- Note any existing `renew_hook`/`deploy_hook`/`pre_hook`/`post_hook` and files under
  `renewal-hooks/`: a `docker restart`/`docker stop` of nginx there is replaced by the reload hook of
  step 5 (a restart would also work with the new mounts, but costs downtime).
- Pause renewal for the duration, so the switch cannot straddle a renewal attempt (the timer from
  the list above; for a cron entry, comment it out):
  `sudo systemctl stop certbot.timer` (snap: `snap.certbot.renew.timer`).

**2. Test the NEW config with the NEW mounts in a throwaway container** (image = nginx pinned in
the merge commit's compose; `--network none` is enough: every upstream is a variable resolved per
request, the same way `scripts/nginx-config-test.sh` runs in CI; the host's gitignored files under
`nginx-config/` are copied first so the test sees what the real container will see):
```
T=$(mktemp -d /tmp/q12.XXXX)
cp -a nginx-config "$T/" && git archive "$MERGE" nginx-config | tar -x -C "$T"
IMG=$(git show "$MERGE:docker-compose.unified.yml" | sed -n 's/^[[:space:]]*image:[[:space:]]*\(nginx:[^[:space:]]*\).*/\1/p' | head -1); echo "$IMG"
docker run --rm --network none \
  --cap-drop ALL --cap-add NET_BIND_SERVICE --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add DAC_OVERRIDE \
  --security-opt no-new-privileges:true \
  -v "$T/nginx-config:/etc/nginx/custom:ro" \
  -v /etc/letsencrypt/live/profk.uz:/etc/letsencrypt/live/profk.uz:ro \
  -v /etc/letsencrypt/archive/profk.uz:/etc/letsencrypt/archive/profk.uz:ro \
  "$IMG" nginx -t -c /etc/nginx/custom/nginx.profk.conf
```
Must end with `test is successful`; otherwise STOP (nothing has changed yet; `rm -rf "$T"`, restart
the certbot timer).

**3. Switch — one command line:**
```
git merge --ff-only "$MERGE" && docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml up -d --no-deps nginx
```

**4. Verify:**
```
sleep 10; docker inspect -f '{{.State.Status}} health={{.State.Health.Status}} restarts={{.RestartCount}}' infrasafe-nginx-1
docker exec infrasafe-nginx-1 nginx -t -c /etc/nginx/custom/nginx.profk.conf
docker exec infrasafe-nginx-1 ls /etc/letsencrypt/live          # only: profk.uz
curl -fsS -o /dev/null -w 'profk.uz/health %{http_code}\n' https://profk.uz/health        # 200
curl -sS -o /dev/null -w 'assets.profk.uz %{http_code}\n' https://assets.profk.uz/        # TLS ok, not 000/5xx
curl -sS -o /dev/null -w 'profk.uz/uk/ %{http_code}\n' https://profk.uz/uk/              # UK panel answers
for h in profk.uz assets.profk.uz; do echo "== $h"; echo | openssl s_client -connect "$h:443" -servername "$h" 2>/dev/null | openssl x509 -noout -subject -dates; done
sudo openssl x509 -noout -dates -in /etc/letsencrypt/live/profk.uz/fullchain.pem   # same dates as served
```
`running health=healthy restarts=0` (health may read `starting` for the first 10 s — repeat), both
names serve the dates of the file on disk. Then `rm -rf "$T"`.

**5. Rollback** (if step 3 or 4 fails) — back to PREV recorded in step 0, which carried the old
three file mounts and worked; `reset --hard` is exact here because the tree was clean and the delta
is #351 only (it restores `docker-compose.profk.yml` and `nginx-config/nginx.profk.conf`, plus
#351's docs/test):
```
read PREV MERGE < ~/q12-commits
git reset --hard "$PREV" && docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml up -d --no-deps nginx
docker exec infrasafe-nginx-1 nginx -t -c /etc/nginx/custom/nginx.profk.conf
curl -fsS -o /dev/null -w '%{http_code}\n' https://profk.uz/health
sudo systemctl start certbot.timer
```
After a rollback profk stays BEHIND `main` with #351 merged: no `update-production.sh` there until
the cause is fixed (it would bring #351 back through Step 6b and fail).

**6. Renewal hook** (host, once): `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh`, mode
0755 — certbot runs it only after a certificate was actually renewed:
```
sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null <<'EOF'
#!/bin/sh
set -e
docker exec infrasafe-nginx-1 nginx -t -c /etc/nginx/custom/nginx.profk.conf
docker exec infrasafe-nginx-1 nginx -c /etc/nginx/custom/nginx.profk.conf -s reload
EOF
sudo chmod 0755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
sudo /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
sudo certbot renew --cert-name profk.uz --dry-run          # renewal path works (webroot through the edge)
sudo systemctl start certbot.timer
```
Remove/replace an old restart hook found in step 1. After the real renewal (~03.12) `notBefore` of
the served certificate must move on both names (the `openssl s_client` loop of step 4).

## DB-stored config toggles (in `integration_config`, not env)
UK integration is DB-gated — on a fresh DB it seeds **off**, so inbound webhooks 503 until enabled:
```
UPDATE integration_config SET value='true'                 WHERE key='uk_integration_enabled';
UPDATE integration_config SET value='https://profk.uz/uk'  WHERE key IN ('uk_api_url','uk_frontend_url');
```
Restart the app afterwards (`up -d --force-recreate app`) to drop the config cache.

## UK stack (variant A)
The UK team deploys their own stack on this host, attached to the existing `uk-network`, keeping the
edge contract (`uk-management-api:8080`, `uk-access-api:8080`, `uk-frontend:80`). See
`docs/audit/2026-07-06-R2-15-uk-adoption-spec.md` for the full contract. Their webhook secrets must
match our `INFRASAFE_WEBHOOK_SECRET` / `UK_WEBHOOK_SECRET`.

## Future updates to profk

### Target flow — `update-production.sh` (GHCR pull, R2-15)
`update-production.sh` is now env-parameterized: `DEPLOY_ENV` defaults to `prod` = **profk**
(it selects `-f docker-compose.unified.yml -f docker-compose.profk.yml`, `.env.prod`, the
`profk.uz` edge/verify URLs, and the migrate `-f` set automatically). One command does the whole
safe deploy — pull-preflight (before any schema change) → `migrate status/up` → retag → `--no-build`
switch → dist-extract → health → verify → edge smoke → bounded image retention, with the ERR-trap
rollback:
```
cd /opt/infrasafe
./update-production.sh                 # DEPLOY_ENV=prod is the default (profk)
# promotion (ship exactly the SHA validated on staging):
DEPLOY_TARGET_COMMIT=<qa'd-sha> ./update-production.sh
```
It reloads the edge automatically when `nginx-config/` changed this release (Step 6b: `nginx -t`
then `-s reload`); a compose-level nginx `command`/mount change still needs a manual
`docker compose -f docker-compose.unified.yml -f docker-compose.profk.yml up -d --force-recreate nginx`.

**One-time cutover to pull-mode** (until done, profk still host-builds):
1. Land the R2-15 Phase-A change on `main`; wait for the CI merge run to push
   `ghcr.io/a-afanasyev/infrasafe-app:sha-<merge>` + `:main`; confirm the package exists.
2. On profk, one-time GHCR login (token OUTSIDE the repo tree):
   `docker login ghcr.io -u a-afanasyev --password-stdin < ~/.infrasafe/ghcr-token` (PAT with
   `read:packages`, chmod 600). Dry-run `docker pull ghcr.io/a-afanasyev/infrasafe-app:main`.
3. **Deploy #1** — one last host-build via the break-glass below (it also `git pull`s the new script);
   run `docker builder prune -af` + check `df -h` first.
4. **Deploy #2** — `./update-production.sh` (registry mode) is the first real pull deploy.

### Break-glass — legacy host build (GHCR/CI down)
```
APP_IMAGE_SOURCE=build ./update-production.sh   # host-builds the merged worktree (OPS-001 disk risk;
                                                # NOT pre-migrate-safe — schema is already applied)
```
**Pull gotcha:** `docker-compose.profk.yml` + `nginx-config/nginx.profk.conf` existed on the host as
UNTRACKED before this commit. After merging this, on profk run once
`git rm --cached` is NOT needed — instead remove/stash the untracked copies (they are byte-identical
to what's committed) so `git pull` fast-forwards cleanly, e.g. `git checkout -- docker-compose.profk.yml
nginx-config/nginx.profk.conf` after verifying `git status` shows them as the same content.
