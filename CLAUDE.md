# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

InfraSafe is a digital IoT monitoring platform for multi-apartment buildings (Russian-language UI). It collects data from intelligent controllers (industrial PCs with sensors), processes metrics, and provides real-time visualization through interactive Leaflet maps and analytics dashboards. The system monitors electrical supply, water systems, heating, and environmental conditions with automated alerting. Includes integration module with external UK (Управляющая Компания) management bot for bidirectional building and request synchronization.

**Tech stack**: Node.js 22+ / Express.js backend, PostgreSQL 15+ with PostGIS, vanilla JavaScript frontend (Leaflet.js + Chart.js), Docker Compose orchestration, Nginx reverse proxy.

**Active branches**:
- `main` — production backend + legacy frontend + full UK integration (Phases 1-5 merged) + Phase 5-12B refactors + esbuild bundler + коммерческий лендинг (`frontend-html/solutions/`, с 11.10.2026 — главная infrasafe.uz, карта на `/map`)
- `feature/frontend-redesign` — заброшен: ветка осталась только локально (последний коммит 28.03.2026), на GitHub удалена, в main не слита

## Key Commands

### Development
```bash
docker compose -f docker-compose.dev.yml up --build   # рекомендуемый режим
```
Остальные команды — это `scripts` в `package.json` (`npm run dev`, `npm start`,
`npm run lint`, `npm test`, `npm run test:unit` и прочие).

### Testing
Из манифеста не выводится:
```bash
npm run test:db     # [R2-24] против ЖИВОГО Postgres, без мока БД (tests/jest/db/)
npm run test:e2e    # настоящие docker-контейнеры (tests/jest/e2e/)

# единая обвязка, требует запущенного API
./tests/orchestrator/unified-test-runner.sh all|quick|health
```
Подробности, включая авторизацию E2E с обязательной 2FA — `tests/CLAUDE.md`.

### Database
```bash
psql postgresql://postgres:postgres@localhost:5435/infrasafe   # docker пробрасывает 5435
```
Схема — `database/init/01_init_database.sql`, сиды — `02_seed_data.sql`;
init-скрипты запускает entrypoint docker.

Миграции, раннер (`scripts/migrate.sh`, AUD-002) и решения по отдельным
миграциям — `database/migrations/CLAUDE.md` и `README.md` рядом с ним.

## Architecture

### Authentication
- **Default-deny JWT** middleware in `src/routes/index.js` — all routes require auth by default
- Public routes allowlist (source of truth: `PUBLIC_ROUTES` in `src/routes/index.js:101-135`): POST `/auth/login`, `/auth/refresh`, `/auth/verify-2fa`, `/auth/setup-2fa`, `/auth/confirm-2fa`, POST `/metrics/telemetry`, GET `/buildings-metrics`, GET `/uk-requests-metrics`, GET `/uk-buildings-metrics`, GET `/map-layer-counts`, GET `/`, POST `/webhooks/uk/building`, POST `/webhooks/uk/request`. **`/auth/register` is NOT public** — R2-01 removed it (no self-registration UI; registration is an admin operation, guarded by `isAdmin` in `authRoutes.js`). `/csp-report` is reachable without auth too, but by mount order (`routes/index.js:98`, before the default-deny middleware), not via the allowlist — the browser cannot attach an `Authorization` header to `report-uri` POSTs. The three UK/map inventory routes are public to JWT but NOT unauthenticated: `/uk-*-metrics` require `x-service-token` (H-4), `/map-layer-counts` returns integers only.
- `optionalAuth` on `/buildings-metrics` — anonymous gets truncated data, authenticated gets full metrics
- `isAdmin` guards on: admin routes, analytics transformer CRUD, power-analytics refresh, controller status updates, integration config/logs/rules
- JWT with refresh tokens, blacklist, and persistent account lockout (`src/middleware/auth.js` + `src/models/AccountLockout.js`, migration 013)
- **Блокировка входа — по источнику, не по учётной записи** (аудит #12): парольные промахи пишутся в `account_lockout` под ключами `src:<источник>|<субъект>` (порог 5) и `acct:<субъект>` (порог 50, все источники) и НЕ зеркалятся в `users.account_locked_until` — аноним не может закрыть администратору вход (сессии блокировка не обрывала и раньше: с S-AUTH-1 middleware этот столбец не проверяет). Источник — `req.ip` через `src/utils/clientSource.js` (IPv6 → /64). Попытка **резервируется до bcrypt** (Q-11, `AccountLockout.reserveAttempt` — атомарный UPSERT, номер сверх порога = отказ; действующая блокировка отбитыми попытками не продлевается; успех снимает оба счётчика, но НЕ трогает `users.account_locked_until` — R-05: иначе вход, гонящийся с пятым неверным кодом 2FA, стирал свежую блокировку; `AccountLockout.clearAttempts` удаляет только строку таблицы) — не возвращать «прочитал → сверил → записал», параллельная пачка его обгоняет. Учётную запись целиком по-прежнему блокируют промахи 2FA (`2fa:user:<id>`) и повторной проверки пароля (`reauth:uid:<id>`): попытка тоже резервируется ДО сверки, запирает (`User.lockUntil`) промах на пороге (U-14); имена пользователей с префиксами `src:`/`acct:`/`2fa:`/`reauth:`, с пробелом по краям и с управляющими символами запрещены (`validateUserData`, R-06). `authenticateUser(login, password, req.ip)` — третий аргумент обязателен для нового вызывающего, иначе все входы сольются в источник `unknown`.
- **2FA (TOTP)**: mandatory for admin accounts. Login returns `{ requires2FA | requires2FASetup, tempToken }` (no `accessToken`); flow completes via `/auth/verify-2fa` or `/auth/setup-2fa` → `/auth/confirm-2fa`. **Setup requires a one-time enrollment token** (S-AUTH-6, migration 051): issued only by host CLIs (`create-admin`, `reset-2fa`, `issue-2fa-enrollment`), SHA-256 + 24 h expiry in `users`, sent as `enrollmentToken` to both setup endpoints, consumed by the same UPDATE that enables 2FA. A wrong/expired token is a miss for the SOURCE (`src:<source>|enroll:uid:<id>`, threshold 5), never for the account; issuing a token also drops a pending secret and clears the account's 2FA lock (operator re-issue = unlock). `generateSetup()` is idempotent — same secret returned until `confirmSetup()` succeeds, so refreshing the QR page doesn't invalidate prior scans (`src/services/totpService.js`).
- **Auth-куки — `Path=/api`** (аудит 05.11.2026, S-PERIM-2): `access_token`/`refresh_token`/`temp_token` браузер шлёт только под `/api/*` — на `/uk/*` (стек УК за тем же edge), `/map` и статику они не уходят. При выдаче новых кук старые с `Path=/` стираются явно, `clearAuthCookies` чистит оба пути (RFC 6265: удаление только с тем же Path). `src/utils/authCookies.js`.
- **Admin login flow** (2026-04-17): `admin.html` delegates login entirely to `/login.html`. `public/admin-auth.js` only validates the token in localStorage and intercepts `window.fetch` to add `Authorization: Bearer`; when unauthenticated it redirects to `/login.html`, which writes `admin_token` back and redirects to `/admin.html`.
- **Map-page login modal — порядок веток 2FA**: в инлайн-модалке `public/script.js` проверять `requires2FA` / `requires2FASetup` ДО терминальной ветки `success` (зеркалить `public/login.js`) — бэкенд для админа возвращает `{success:true, requires2FA:true, tempToken}`, и обратный порядок закрывает модалку без выдачи куки. `completeMapLogin`: закрыть модалку и переключить кнопку входа ДО `await loadData()`, обернув в try/catch. Нарратив фикса 2026-05-24 — `docs/audit/CLAUDE-MD-ARCHIVE.md`.

### Key Patterns
- **Circuit Breaker**: `src/utils/circuitBreaker.js`, used in `analyticsService.js` (Analytics/MV/AnalyticsDB), `alertService.js` (AlertsDB) and `authService.js` (BlacklistDB) for fault tolerance
- **Multi-layer Caching**: `src/services/cacheService.js` (in-memory, Redis-ready)
- **Alert Cooldown**: 15-minute cooldown between identical alerts in `src/services/alertService.js`
- **Alert Event Bus** (Phase 7 + Sprint 10): `src/events/alertEvents.js` — `EventEmitter` decouples `controllerService` → `alertService` → `ukIntegrationService`; breaks prior circular requires. Events: `LEAK_CHECK` / `VOLTAGE_CHECK` / `HEATING_CHECK` (от `metricService`), `ALERT_CREATED`, `UK_REQUEST_RESOLVED`, plus Sprint 10: `VERIFY_TRANSFORMER` / `VERIFY_LEAK` / `VERIFY_VOLTAGE` / `VERIFY_HEATING`, `ALERT_REOPENED`, `ALERT_ENGINEER_REQUIRED`, `ALERT_SUPPRESSED`.
- **UK Outbox + Drain Worker** (Sprint 9 / FIX-007): `src/models/UkOutbox.js` + `src/services/uk/ukOutboxService.js` + `src/clients/ukWebhookClient.js`. Persistent outbox (migration 022) drained by singleton worker (mirrors `mvRefreshService` pattern) at ≤30/мин with `pg_try_advisory_lock` for multi-replica safety. Sign-at-send-time HMAC-SHA256 (UK 300s window); body stored as `TEXT` not `JSONB` for byte stability; `ON CONFLICT (event_id) DO NOTHING` for idempotent enqueue; dead-letter writes to `infrastructure_alerts.data.notification_failures`. Перед отправкой `alert.created` по алерту, который уже не `active`/`acknowledged`, строка уходит в dead с `alert_closed: …`, связка ARM → `cancelled` (R-12; `alert.escalated`/`alert.engineer_required` не проверяются). Простой УК виден по `infrasafe_uk_outbox_oldest_pending_age_seconds` и warn «UK not accepting events» после 10 мин повторов (R-13).
- **Alert gates (Sprint 10 + B-009)**: политика per-rule (persistence_seconds, min_affected_buildings, verification_grace/window, max_reopens_per_24h, reopen_urgency_bump) в `alert_rules` (migration 024). `alertService.createAlert` gates (действуют и при `enabled=false` — выключатель отменяет только заявку в УК, U-04): **season** (B-009) + **подавление/верификация** (Q-03: на обычном пути — не verify, не `bypassGates` — `null`, если по `(infra_type, infra_id)` и семейству типа (R-03, `alertConstants.alertTypeFamily`: оба TRANSFORMER_* — одно семейство, то же, что у верификатора) есть активная `alert_suppressions` или `pending` `alert_verifications` до `window_until` либо живого `dispatch_lease_until` (R-08); переоткрытием владеет верификатор) + persistence (SQL против `metrics`, окно `NOW()−max(2×min,600s)`: VOLTAGE/HEATING+controller — **непрерывная авария** от последнего здорового сэмпла, тот же `checkVerifyPersistenceGate`, что у verify; LEAK на обычном пути (R-04) терпит одиночный здоровый сэмпл — разрыв = два здоровых подряд, алерт при ≥2 аварийных из последних 3 и отрезке ≥ min; verify-путь строгий для всех; TRANSFORMER_* на обычном пути (R-02) — удержанная за `min_persistence_seconds` загрузка ≥ `threshold_used`, ≥2 сэмпла на контроллер, verify — fail-open) + affected-buildings count. **Season gate runs FIRST** — он синхронный и не ходит в БД, поэтому внесезонные алерты не платят за агрегацию. `alertGates.checkSeasonGate(alertData, rule, now)` читает `alert_rules.season_from`/`season_to` (`CHAR(5)` `'MM-DD'`, migration 041): обе NULL = круглый год (все pre-B-009 правила — поведение не менялось); wrap-around через Новый год — ОСНОВНОЙ случай, не краевой (`from > to` → `today >= from OR today <= to`, отопительный сезон `10-15..04-15`); границы включительно; полузаполненная пара — fail-open + warn (DB CHECK её запрещает, но глушить эскалацию поверх полуотредактированной строки было бы хуже). `now` инжектируется для тестов. Окно включает оператор в админ-панели «Правила эскалации» (`season_from`/`season_to` в `AlertRule.EDITABLE_FIELDS`, nullable, патчатся ПАРОЙ одним PATCH из `_mkSeasonCell` — UI не может отправить полпары).
- **Alert verification + reopen (Sprint 10, LIVE на проде, `ALERT_VERIFICATION_ENABLED=true`)**: `alertService.resolveAlert` (системный путь) → статус `resolved_verifying` + enqueue `AlertVerification`. `src/services/alertVerificationService.js` — синглтон (зеркалит паттерн `ukOutboxService`, advisory_lock `849608648`, тик 15s): pickDue + suppression check + reopen-quota check → markPassed / markReopened (новый алерт с `reopen_sequence=N+1`, `reopen_chain_id`, `related_request_number`, urgency bump) / markEngineerRequired / markSuppressed. **B-020**: каждый terminal-исход делает write-back в `infrastructure_alerts.status` через `_finalizeAlertStatus(originalAlertId, status)` — passed/reopened/suppressed/skipped → `resolved`, engineer_required → `engineer_required`; без этого `resolved_verifying` — тупик. Finalize вызывается ПЕРЕД `mark*` (finalize-first → self-healing при крэше между двумя UPDATE, идемпотентность через `WHERE status='resolved_verifying'` guard). `src/models/AlertSuppression.js` keyed on `(infra_type, infra_id, alert_type)` — suppression переживает reopen и (Q-03) глушит новые алерты обычного пути `createAlert`; эскалация напряжения на месте (`_escalateAlert`) идёт мимо `createAlert` и уже ОТКРЫТЫЙ алерт поднимает до CRITICAL и под подавлением. Schema: migrations 024–027, 031 (backfill осиротевших), 033, 034.
- **Reopen-чекеры + durable-доставка (AUD-001 PR-B/PR-C)**: 4 `VERIFY_*`-листенера в `alertService` гоняют чекеры в verify-режиме (`opts.reopenContext`): freshness-probe (последний профильный сэмпл должен быть аварийным) + `observationSince`-clamp (только пост-resolve телеметрия) + continuous-fault persistence gate (отсчёт от последнего healthy) + transformer direct-load `_getTransformerLoadSince` (мимо MV/кэша, FILTER против silent-controller dilution) + `{checked}`-контракт; `_findSupersedingAlert` chain-match→fallback→adoption (целостность цепи/квоты); checked-ack (`markChecked`: window-expired `passed` требует `last_checked_at`, иначе `skipped`); engineer-эскалация мимо AlertRequestMap (детерминированный UUIDv5 event_id, enqueue вне `UK_USE_WEBHOOK_SENDER`). Доставка (PR-C): re-emit `VERIFY_*` — `markDispatched` ставит `next_dispatch_at`=NOW+60s + `dispatch_lease_until`=NOW+240s, re-вызываемый; `pickDue` fair-queue (`ORDER BY COALESCE(next_dispatch_at, run_at)` + due-gate — без fresh/retry-starvation); **lease-gate** блокирует ВСЕ terminal-ветки retry (window-expired/suppression/quota), пока `dispatch_lease_until>NOW()` — поздний reopen от медленного чекера всегда привязывается к `pending`-строке; `_deferToLease` сдвигает `next_dispatch_at`=lease (не глушит очередь); reconcile-first и на in-window `attempts>0`; engineer-sweep `_sweepEngineerNotifications` (в `_tick` после drain, тот же advisory-lock; `uk_notified_at`/`markUkNotified` at-least-once ack; fair-rotation `uk_notify_next_attempt_at`, defer-до-emit, emit после release); `UkOutbox.reviveDead` (рестартит `created_at` против revive↔stale-петли) + drain-TTL guard `ukOutboxService._isStale` (mark-dead строк старше `UK_OUTBOX_MAX_AGE_HOURS`=24ч → не бёрстить устаревшие тикеты в УК при флипе sender-флага). `DISPATCH_LEASE_SECONDS=240` — operational bound (НЕ доказанный максимум; превышение ⇒ недосчёт квоты на 1, но reopen-алерт всё равно создаётся и доходит до УК), калибровать по реальной latency чекера. Header note для любой будущей синтетики: подпись входящих от УК — `x-webhook-signature: t=<ts>,v1=<hex>` (НЕ `X-Signature` — он срезается/лоуэркейсится по пути и даёт `401 signature no_header`). История AUD-001 и прод-приёмка Sprint 10 — `docs/audit/CLAUDE-MD-ARCHIVE.md`.
- **Admin Rules Editor + Audit Log** (Sprint 10 PR-5): `src/models/AlertRule.js` `EDITABLE_FIELDS` whitelist + `update(id, fields, userId, reason)` diff-then-PATCH-then-audit + `listWithStats(days)` LATERAL join for per-rule alert/escalation/reopen counts. `src/models/AlertRuleChange.js` writes one audit row per changed field (migration 029). Admin UI panel "Правила эскалации" in `admin.html` + `public/admin.js` `renderIntegrationRules`; client-side bounds mirror in `public/utils/ukRulesValidation.js`. Endpoints: `GET /api/integration/rules/stats`, `PATCH /api/integration/rules/:id`, `POST /api/integration/rules/:id/toggle`, `GET /api/integration/rules/:id/history`. CRITICAL-rule disable shows confirmation modal.
- **CRUD Factory** (Phase 6): `src/models/factories/createCrudModel.js` and `src/controllers/factories/createCrudController.js` — used by `ColdWaterSource`, `HeatSource`; generate a `{ findAll, findById, create, update, delete }` model class and matching controller from a table descriptor.
- **Admin Query Helpers** (Phase 5): `src/utils/adminQueryBuilder.js` (`buildPaginatedList()` with filter kinds exact/like/gte/lte, sort alias map, group-by) and `src/utils/dynamicUpdateBuilder.js` (`buildUpdateQuery()` with `ALLOWED_UPDATE_TABLES` whitelist). Shared by 8 admin controllers; `IDENT_RE` regex validates every identifier before it reaches SQL.
- **Persistent Account Lockout** (Phase 12B.3): `src/models/AccountLockout.js` + migration 013 — replaces in-memory `Map` so lockout state survives restart and is consistent across replicas. **Блокировка действует только на вход** (пароль, 2FA, reauth), а не на выданные токены — с аудита 05.11.2026 (S-AUTH-1): иначе 5 неверных паролей по известному логину с чужого IP гасили живые сессии админа. Отзыв сессий — только `password_changed_at` / `sessions_revoked_at` / `is_active=false` / blacklist.
- **SQL Injection Prevention**: Whitelist validation via `src/utils/queryValidation.js` for sort/order params
- **Standardized Responses**: `src/utils/apiResponse.js` — `sendError`, `sendNotFound`, `sendSuccess`
- **Correlation ID**: `src/middleware/correlationId.js` — request tracing via `x-correlation-id` header
- **Rate Limiting**: `src/middleware/rateLimiter.js` — brute-force and DDoS protection
- **Graceful Shutdown**: SIGTERM/SIGINT handling in `src/server.js` — close HTTP server + DB pool
- **Health Check**: `GET /health` — DB ping, returns `{ status: 'healthy' }` or 503
- **Webhook HMAC Verification**: `src/services/ukIntegrationService.js` — HMAC-SHA256 signature with replay protection (300s tolerance), format `t=<timestamp>,v1=<hex>`. Событие, ещё числящееся в `integration_log` как `pending`, — не дубль: повтор получает 503 + `Retry-After`, а через 10 мин перехватывает его атомарно (`src/services/uk/inboundEvent.js`, U-03). Порядок событий — по `timestamp` тела, а не по приходу: запоздавшее пропускается с 200, статус раньше `request.created` применяется при привязке; события одной сущности применяются по одному, параллельное получает 503 (U-18)
- **Webhook Validation**: `src/utils/webhookValidation.js` — UUID, enum whitelist validation for webhook payloads
- **Integration Event Logging**: `integration_log` table — audit trail for all UK sync operations with retry tracking
- **Raw Body Preservation**: `src/server.js` — `req.rawBody` captured for webhook signature verification
- **Различия площадок в общей разметке**: `frontend-html/`, `css/`, `public/` общие для .105 и profk; отличаются только конфиг nginx и каталог бренда за `/brand/` (`public/brand-default/` против `public/brand-profk/`). Элемент, нужный одной площадке, кладётся в разметку скрытым через CSS-переменную в `css/tokens.css` и включается в `brand-*/brand.css` (пример — пункт «Решения» в шапке карты, `--nav-landing-display`); маршрут — только в конфиге своей площадки. Правка общего HTML под одну площадку меняет и другую.
- **Frontend Bundle Pipeline** (Phase 12B.4): `build/esbuild.config.mjs` emits minified JS + sourcemaps to `public/dist/`; `postinstall` in `package.json` rebuilds on every `npm ci`. HTML pages reference `public/dist/*.js`; production nginx denies `.map` files.

### UK Integration Module
Двусторонняя интеграция с ботом УК: топология сети, файлы бэкенда, outbox и
drain-воркер, HMAC-подписи, эндпоинты — вынесено в скилл **`uk-integration`**
(`.claude/skills/uk-integration/SKILL.md`).

## Environment Variables
Полный справочник переменных, флаги интеграции с УК, шлюзы верификации алертов и
ручной чек-лист PR-6 перед выкаткой — скилл **`env-reference`**
(`.claude/skills/env-reference/SKILL.md`). Актуальный список обязательных на
проде — `src/config/env.js`.

## Docker Services
nginx (8088), app (3000), postgres (5435), redis. Состав compose, роли БД
(`infrasafe_app` против `infrasafe_runtime`), неизменяемый образ приложения
(SEC-14/15) и доставка `public/dist` — скилл **`infrasafe-runtime`**
(`.claude/skills/infrasafe-runtime/SKILL.md`).

**Что какой адрес показывает** (на infrasafe.uz `/` — лендинг, карта на `/map`;
на profk `/` — панель УК), откуда берутся файлы и как выкатить правку страниц
без пересборки образа — `docs/PUBLISHING.md`.

**Помните при выкатке:** изменения бэкенда требуют пересборки образа —
одного `git pull` недостаточно. **Бамп образов postgres/redis/nginx в compose
сам по себе ничего не меняет**: `update-production.sh` пересоздаёт только app —
контейнер с новым пином пересоздаётся отдельно, в окно (`up -d --no-deps <svc>`,
для postgres — после дампа и с `ALTER EXTENSION postgis UPDATE`). Дрейф ловит
Step 5b деплоя (`scripts/compose-drift-check.sh`, Check C) — аудит 05.11.2026, H-1.

## Test Data
- **Admin**: admin / admin123 — только в dev: его создаёт `database/dev-seed/dev_admin.sql` через одноразовый сервис `dev-seed` в `docker-compose.dev.yml` (A12-16). В `database/init/` пользователей нет — каталог идёт в боевой bootstrap; на боевой площадке первый администратор заводится `src/cli/create-admin.js`. Для настройки 2FA нужен ключ подключения: в dev — `docker compose -f docker-compose.dev.yml exec app node src/cli/issue-2fa-enrollment.js admin` (S-AUTH-6). Контейнер postgres читает только `.env.db` (A12-17).
- **Test user**: testuser / TestPass123
- **17 buildings** in Tashkent with coordinates, **34 metric records**

## Test Suite
Раскладка наборов, тесты на живом Postgres (`tests/jest/db/`, R2-24) и
авторизация E2E с обязательной 2FA — `tests/CLAUDE.md`.

## Known Architecture Issues

- `public/admin.js` (4,003 lines) and `public/script.js` (2,291 lines) are still monolithic. Phase 12B.4 включила **минификацию**, а не бандлинг (`bundle: false`), поэтому дробить их раньше, чем появится модульный граф, бессмысленно — это лишь размножит глобалы в `window.*` (см. B-004).
- Models execute SQL directly (no repository layer). Phase 6 introduced `createCrudModel` factory for two water-source models; the rest still hand-write queries.
- Duplication across water-related route files remains (Phase 6 factory covers models only).
- Rate-limiter and cache are **Redis-backed hybrids** (`src/middleware/rateLimiter.js:2,4`, `src/services/cacheService.js:2` — Redis when `REDIS_URL` is set, in-memory Map fallback otherwise), so multi-replica is already coordinated. Sprint 9 outbox (`uk_outbox`) and Sprint 10 verification queue (`alert_verifications`) are DB-backed with `pg_try_advisory_lock` for cross-replica coordination.
- `alertService` persistence gate is implemented for LEAK_DETECTED / VOLTAGE_ANOMALY / HEATING_FAILURE on the controller path (continuous fault since the last healthy sample, Q-08; leak tolerates one healthy sample on the ordinary path, R-04) and for TRANSFORMER_* (R-02, held load). **Transformer load = SUM over controllers** of buildings for which it is the PRIMARY transformer (migration 047, R-01; before it was the mean per-controller current) × 0.23 kV — PHASE voltage, since phase currents are summed (migration 053, U-01; 0.4 overstated the load by √3); the map and the forecast follow the same rule. The ordinary `checkTransformerLoad` decides on CURRENT load — `alertQueries.getTransformerLoadSince`, latest sample per controller within `TRANSFORMER_CURRENT_LOAD_WINDOW_SECONDS` (15 min), no fresh sample → no alert, no cooldown after a healthy check (R-07); the 24h MV value is display-only. Transformer checks run after every successful MV refresh (`mvRefreshService._tick` → `alertService.checkAllTransformers()`, Q-02) — the map popup no longer triggers them (`TRANSFORMER_CHECK` removed, R-09); MV numeric columns are converted to numbers in `Transformer.getLoadAnalytics`/`getAllWithLoadAnalytics`/`getOverloadedTransformers` (Q-01 — before that `load_percent` came as a string and overload alerts were never created).
- **LEAK auto-trigger now live (B-005-LEAK, 2026-05-26)**: `metricService.createMetric` эмитит `alertEvents.LEAK_CHECK` после `leak_sensor=true` insert (с Q-07 — только если метка устройства не старше `ALERT_RECENT_WINDOW_SECONDS`=600 с: досылка истории хранится без проверок; расхождение часов вне ±120 с видно в `controllers.clock_skew_seconds`, логе и гейдже `infrasafe_controllers_clock_skewed`; контракт приёма — `docs/architecture/telemetry-contract.md`); `alertService.checkLeak(controllerId)` listener → persistence-gated `createAlert` → UK pipeline. End-to-end ~5 сек в проде verified. **VOLTAGE + HEATING auto-trigger ТОЖЕ live** (B-005 Sprint 11): `metricService._emitAlertChecks` эмитит `VOLTAGE_CHECK` при любом non-null фазном напряжении и `HEATING_CHECK` при `hot_water_in_temp` → listeners `checkVoltage`/`checkHeating`. Voltage-пороги: warn 198-242, crit 180-260; persistence WARNING=60s / CRITICAL=10s. **VOLTAGE escalate-in-place LIVE (AUD-006, 2026-06-12, migration 035):** WARNING→CRITICAL обновляет тот же `alert_id` in-place (UPDATE severity + реактивация + immediate notification) вместо drop'а; UK-нотификация эскалации (`alert.escalated`) gated `UK_ESCALATION_NOTIFY` (default off, dormant до подтверждения УК). Прод-synthetic verified (controller 2: alert_id сохранён WARNING→CRITICAL). Cooldown gotcha (commit `e15436f`): для checkLeak/checkVoltage/checkHeating/checkTransformerLoad bump `lastChecks` ТОЛЬКО на success — gate denial должен оставлять cooldown unset, иначе persistence-gate маскируется до конца cooldown window'а.

## Enforced rules (OPS-003, 2026-08-12)

Эти правила существовали давно и держались на внимании. 12.08.2026 стало видно,
что этого мало: коммит уехал прямо в `main` мимо PR, а деплой на .105 без
`DEPLOY_ENV` откатился, потому что сверял выдачу с чужим доменом. Теперь они
**исполняются**, а не декларируются.

**Коммиты и ветки**
- `main` защищён на стороне GitHub: прямой push отклоняется, merge только через
  PR, обязательны проверки `Lint`, `Tests & Coverage`, `E2E (Docker stack)`,
  `Secret scan (gitleaks)`, `npm audit`, `Docker image`, `Analyze JavaScript/TypeScript`.
  `enforce_admins` включён — правило действует и на владельца, иначе оно не
  правило. Снять на время аварии:
  `gh api -X DELETE repos/a-afanasyev/infrasafe/branches/main/protection`.
- Локальные хуки в `.githooks/` (подключаются автоматически через `postinstall`
  → `npm run hooks:install`): `pre-push` отклоняет пуш в `main`, `commit-msg`
  требует формат `<тип>[(область)]: описание`. Хуки — не рубеж, а быстрый ответ:
  настоящий рубеж на сервере. Осознанный обход — `--no-verify`.

**Выкатка**
- `update-production.sh` больше НЕ имеет умолчания по площадке. Профиль берётся
  из `DEPLOY_ENV`, иначе из файла `.deploy-env` в корне репозитория на хосте
  (gitignored — он описывает машину, а не проект), иначе деплой отказывается
  стартовать до первого изменения. Молчаливое `prod` на .105 давало не ошибку,
  а худшее: деплой доходил до конца и откатывался на byte-verify, оставляя
  расползшееся состояние (git смержен, образ откачен).
- Значения `.deploy-env` в checkout'е на хосте: `prod` — на profk,
  `infrasafe` — на infrasafe.uz.

NEVER delete the project directory or run rm -rf in the project root.
