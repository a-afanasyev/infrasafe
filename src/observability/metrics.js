'use strict';

/**
 * [AR-2 / Task 6] Прикладные метрики InfraSafe в формате Prometheus.
 *
 * ⚠️ ИМЕНА СЕРИЙ — ВНЕШНИЙ КОНТРАКТ. Они зафиксированы в отдельном репозитории
 * `profk-observability` ЕЩЁ ДО появления этого кода:
 *   - `alloy/config.alloy` — строфа скрейпа `infrasafe_app`: путь
 *     /internal/metrics, bearer-токен, интервал 30 с;
 *   - `prometheus/rules/infrasafe.yml` — правила, ссылающиеся на конкретные
 *     имена. Переименование здесь ломает алерты там, причём молча: правило на
 *     несуществующую серию не срабатывает НИКОГДА — худший вид ложной зелёности.
 *
 * Дисциплина кардинальности: метки только из ограниченных перечислений
 * (тип алерта, severity, исход, имя предохранителя). Никаких id зданий,
 * контроллеров или трансформаторов — иначе число серий растёт с данными.
 *
 * Модуль намеренно «листовой»: зависит только от prom-client, config/database,
 * config/telemetryContract (константы, без зависимостей) и logger. Благодаря этому его может требовать даже utils/circuitBreaker, не
 * создавая цикла.
 */

const client = require('prom-client');
const db = require('../config/database');
const logger = require('../utils/logger');
const { LIVE_SKEW_TOLERANCE_SECONDS, CLOCK_SKEW_WINDOW_SECONDS } = require('../config/telemetryContract');

const registry = new client.Registry();

// Числовое выражение состояния предохранителя: правилам нужен порядок
// (0 → норма, 2 → отказ), строковая метка для этого не годится.
const BREAKER_STATE_VALUE = Object.freeze({ CLOSED: 0, HALF_OPEN: 1, OPEN: 2 });

// ---------------------------------------------------------------- счётчики --

const alertChecksTotal = new client.Counter({
    name: 'infrasafe_alert_checks_total',
    help: 'Проверок условий алертов, по типу и исходу (created|gate_denied|deduped|cooldown|error|healthy|no_data|incomplete)',
    labelNames: ['type', 'outcome'],
    registers: [registry]
});

const alertsCreatedTotal = new client.Counter({
    name: 'infrasafe_alerts_created_total',
    help: 'Созданных алертов, по типу и серьёзности',
    labelNames: ['type', 'severity'],
    registers: [registry]
});

const circuitBreakerOpenedTotal = new client.Counter({
    name: 'infrasafe_circuit_breaker_opened_total',
    help: 'Сколько раз предохранитель переходил в OPEN',
    labelNames: ['breaker'],
    registers: [registry]
});

const outboxDeadTotal = new client.Counter({
    name: 'infrasafe_uk_outbox_dead_total',
    help: 'Строк uk_outbox, помеченных dead (исчерпаны попытки доставки в УК)',
    registers: [registry]
});

// [Q-14] Без меток: user_id в метке — серия на каждого атакуемого.
const authAccountBrakeTrippedTotal = new client.Counter({
    name: 'infrasafe_auth_account_brake_tripped_total',
    help: 'Срабатываний общего тормоза входа acct: (50 парольных промахов со всех источников)',
    registers: [registry]
});

const collectErrorsTotal = new client.Counter({
    name: 'infrasafe_metrics_collect_errors_total',
    help: 'Ошибок сбора гейджей из БД во время скрейпа (значения при этом устаревают)',
    labelNames: ['collector'],
    registers: [registry]
});

// ------------------------------------------------------------------ гейджи --

const circuitBreakerState = new client.Gauge({
    name: 'infrasafe_circuit_breaker_state',
    help: 'Состояние предохранителя: 0=CLOSED, 1=HALF_OPEN, 2=OPEN',
    labelNames: ['breaker'],
    registers: [registry]
});

const verificationWorkerLastTick = new client.Gauge({
    name: 'infrasafe_verification_worker_last_tick_timestamp_seconds',
    help: 'Unix-время последнего завершённого тика воркера верификации алертов',
    registers: [registry]
});

/**
 * Гейджи, значение которых живёт в БД, а не в процессе.
 *
 * Почему из БД, а не счётчиком в памяти: при рестарте процесса счётчик
 * обнулился бы, и `time() - 0` дало бы разницу в 56 лет — правило
 * InfrasafeTelemetryStale начало бы firing'овать сразу после каждого деплоя.
 *
 * ⚠️ Почему НЕ через `collect()`-колбэк самого гейджа, как обычно делают:
 * registry.metrics() запускает все `get()` через Promise.all. При АСИНХРОННОМ
 * collect() гейдж уходит в ожидание БД, а счётчик ошибок в это время уже
 * сериализуется — и ошибка сбора появлялась бы только на СЛЕДУЮЩЕМ скрейпе.
 * Поэтому сбор вынесен в явный шаг `refresh()`, который роут ждёт ДО
 * сериализации.
 */
const telemetryLastReceived = new client.Gauge({
    name: 'infrasafe_telemetry_last_received_timestamp_seconds',
    help: 'Unix-время последней принятой телеметрии',
    registers: [registry]
});

/**
 * [M-7/M-11] Признак того, что общие хранилища работают НЕ через Redis.
 *
 * Лимитер, кэш и дедуп вебхуков при ошибке Redis прозрачно падают на
 * per-process Map. Прозрачность и есть проблема: лимит «10 за 15 минут»
 * незаметно превращается в «10×N», где N — число реплик, а дедуп вебхуков
 * перестаёт быть общим. До сих пор об этом сообщала ОДНА строка в логе, и то
 * единожды за жизнь процесса (`_redisDegradedLogged`) — то есть после рестарта
 * повод узнать исчезал.
 *
 * Gauge, а не счётчик: важно текущее состояние, а не число переходов. 1 —
 * деградировали, 0 — работаем через Redis. Правило тревоги строится тривиально:
 * `infrasafe_redis_degraded == 1`.
 */
const redisDegraded = new client.Gauge({
    name: 'infrasafe_redis_degraded',
    help: '1 — общие хранилища деградировали на per-process память вместо Redis, 0 — норма',
    registers: [registry]
});

const expectedControllers = new client.Gauge({
    name: 'infrasafe_expected_controllers',
    help: 'Активных контроллеров, от которых ожидается телеметрия (гейт для правила staleness)',
    registers: [registry]
});

// [Q-07] Сэмплы контроллера с ушедшими часами хранятся, но проверок алертов не
// запускают — без этого гейджа такой контроллер был бы молча «немым». Один
// агрегат, а не серия на контроллер: id контроллера в метке — рост числа серий
// с данными (см. дисциплину кардинальности выше). Кто именно — в
// controllers.clock_skew_seconds и в логе при пересечении допуска.
const controllersClockSkewed = new client.Gauge({
    name: 'infrasafe_controllers_clock_skewed',
    help: 'Отвечающих контроллеров, чьи часы расходятся с сервером больше допуска (их сэмплы не запускают проверок алертов)',
    registers: [registry]
});

const outboxPending = new client.Gauge({
    name: 'infrasafe_uk_outbox_pending',
    help: 'Строк uk_outbox в статусе pending (очередь доставки в УК)',
    registers: [registry]
});

// [R-13] Растёт непрерывно, пока УК недоступна: повторы теперь живут до TTL
// (24 ч), и счётчик dead во время простоя не движется. 0 — очередь пуста.
const outboxOldestPendingAge = new client.Gauge({
    name: 'infrasafe_uk_outbox_oldest_pending_age_seconds',
    help: 'Возраст (с) самой старой pending-строки uk_outbox; 0 — очередь пуста',
    registers: [registry]
});

const DB_COLLECTORS = [
    ['telemetry_last_received', async () => {
        const { rows } = await db.query('SELECT MAX(timestamp) AS last_ts FROM metrics');
        const lastTs = rows[0] && rows[0].last_ts;
        // Телеметрии не было НИ РАЗУ ⇒ публикуем NaN, а не 0. Незаданный гейдж
        // prom-client отдаёт как 0, и тогда `time() - 0 > 900` истинно всегда:
        // правило InfrasafeTelemetryStale firing'овало бы круглосуточно на
        // площадке без контроллеров (случай profk). Сравнения с NaN ложны —
        // это честное «неизвестно» вместо «протухло».
        telemetryLastReceived.set(lastTs ? Math.floor(new Date(lastTs).getTime() / 1000) : NaN);
    }],
    ['expected_controllers', async () => {
        // ⚠️ [042] ИСПРАВЛЕНО: прежняя редакция этого комментария винила
        // `DEFAULT 'active'` у контроллеров со ссылкой на 01_init_database.sql:120.
        // Строка 120 — это `transformers`, где 'active' законен. У `controllers`
        // DEFAULT'а нет вовсе, а домен теперь закреплён CHECK'ом (миграция 042);
        // сид'овые строки со статусом 'active' переведены в 'online'.
        //
        // Счёт от ОБРАТНОГО тем не менее сохранён, и это не наследие: по смыслу
        // ждать телеметрию следует от всего, что не выведено в обслуживание, —
        // включая 'offline'. Молчащий контроллер и есть авария, которую правило
        // обязано увидеть; фильтр по 'online' её бы как раз спрятал.
        //
        // Поэтому считаем от ОБРАТНОГО: ожидается телеметрия от всего, что не
        // выведено в обслуживание. Фильтр `status = 'active'` давал бы на проде
        // 0, гейт `expected_controllers > 0` не проходил бы никогда, и правило
        // InfrasafeTelemetryStale молчало бы вечно — ровно та ложная зелёность,
        // от которой предостерегает profk-observability.
        //
        // 'offline' входит в счёт намеренно: молчащий контроллер — это и есть
        // авария, которую правило обязано увидеть.
        const { rows } = await db.query(
            "SELECT COUNT(*)::int AS count FROM controllers WHERE status IS DISTINCT FROM 'maintenance'"
        );
        expectedControllers.set(rows[0] ? Number(rows[0].count) : 0);
    }],
    ['controllers_clock_skewed', async () => {
        // «Отвечающих» — с приёмом за окно оценки: замолчавший контроллер
        // виден по статусу offline, а не здесь.
        const { rows } = await db.query(
            `SELECT COUNT(*)::int AS count FROM controllers
             WHERE ABS(clock_skew_seconds) > $1
               AND last_heartbeat > NOW() - make_interval(secs => $2)`,
            [LIVE_SKEW_TOLERANCE_SECONDS, CLOCK_SKEW_WINDOW_SECONDS]
        );
        controllersClockSkewed.set(rows[0] ? Number(rows[0].count) : 0);
    }],
    ['uk_outbox_pending', async () => {
        const { rows } = await db.query(
            `SELECT COUNT(*)::int AS count,
                    COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(created_at)), 0)::float8 AS oldest_age
             FROM uk_outbox WHERE status = 'pending'`
        );
        outboxPending.set(rows[0] ? Number(rows[0].count) : 0);
        outboxOldestPendingAge.set(rows[0] ? Math.max(0, Number(rows[0].oldest_age)) : 0);
    }]
];

/**
 * Обновить гейджи из БД. Падение одного коллектора не отменяет остальные и не
 * роняет скрейп: счётчики, живущие в процессе, ценны сами по себе, а факт
 * деградации виден по infrasafe_metrics_collect_errors_total.
 */
async function refresh() {
    for (const [name, collect] of DB_COLLECTORS) {
        try {
            await collect();
        } catch (error) {
            collectErrorsTotal.inc({ collector: name });
            logger.warn(`metrics: сбор ${name} не удался: ${error.message}`);
        }
    }
}

// -------------------------------------------------------------------- API ---

function recordAlertCheck(type, outcome) {
    alertChecksTotal.inc({ type, outcome });
}

function recordAlertCreated(type, severity) {
    alertsCreatedTotal.inc({ type, severity });
}

function setCircuitBreakerState(breaker, state) {
    const value = BREAKER_STATE_VALUE[state];
    if (value === undefined) return;
    circuitBreakerState.set({ breaker }, value);
}

function incCircuitBreakerOpened(breaker) {
    circuitBreakerOpenedTotal.inc({ breaker });
}

function incOutboxDead() {
    outboxDeadTotal.inc();
}

function incAuthAccountBrakeTripped() {
    authAccountBrakeTrippedTotal.inc();
}

function markVerificationTick(unixSeconds = Math.floor(Date.now() / 1000)) {
    verificationWorkerLastTick.set(unixSeconds);
}

/**
 * [M-7/M-11] Отметить состояние общих хранилищ.
 * @param {boolean} degraded true — работаем на per-process памяти
 */
function setRedisDegraded(degraded) {
    redisDegraded.set(degraded ? 1 : 0);
}

/**
 * Метрики процесса (heap, event-loop lag, GC). Вызывается ЯВНО из server.js,
 * а не при загрузке модуля: иначе каждый юнит-тест, косвенно требующий
 * metrics.js, поднимал бы сборщики и таймеры.
 */
function enableDefaultMetrics() {
    client.collectDefaultMetrics({ register: registry, prefix: 'infrasafe_nodejs_' });
}

function resetForTests() {
    registry.resetMetrics();
}

module.exports = {
    registry,
    refresh,
    contentType: registry.contentType,
    recordAlertCheck,
    recordAlertCreated,
    setCircuitBreakerState,
    incCircuitBreakerOpened,
    incOutboxDead,
    incAuthAccountBrakeTripped,
    markVerificationTick,
    setRedisDegraded,
    enableDefaultMetrics,
    resetForTests,
    // экспортируется для тестов и для явности контракта
    BREAKER_STATE_VALUE,
    _gauges: { telemetryLastReceived, expectedControllers, controllersClockSkewed, outboxPending, outboxOldestPendingAge, redisDegraded }
};
