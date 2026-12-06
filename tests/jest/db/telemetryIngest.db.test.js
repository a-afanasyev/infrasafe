/**
 * Приём телеметрии против НАСТОЯЩЕГО Postgres (аудит 28.11.2026: Q-06, Q-07).
 *
 *   Q-06 — каждый сэмпл безусловно ставил контроллеру `online`, затирая
 *          `maintenance`, выставленный оператором.
 *   Q-07 — шлюзы алертов сравнивают метку УСТРОЙСТВА с серверным NOW(), а приём
 *          пускал метки от −24 ч до +5 мин. Контроллер с отставшими часами
 *          принимался, но не алертил никогда — и об этом не знал никто.
 *
 * Всё решается внутри SQL (условный UPDATE, оценка расхождения часов, DEFAULT
 * received_at), поэтому проверка — здесь, на живой схеме. Схема собирается в
 * состоянии ДО миграции 048, в таблицу кладётся строка, затем накатывается сама
 * 048 — так проверяется и её безопасность на непустой таблице.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');
const logger = require('../../../src/utils/logger');
const metricService = require('../../../src/services/metricService');
const alertService = require('../../../src/services/alertService');
const observability = require('../../../src/observability/metrics');
const { waitForIdle } = require('../../../src/utils/workerStop');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const ROOT = path.join(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const INIT = read('database/init/01_init_database.sql');
const INIT_UK = read('database/init/03_uk_integration.sql');
const M048 = read('database/migrations/048_telemetry_received_at.sql');

function extract(sql, re, what) {
    const found = sql.match(re);
    if (!found || !found.length) throw new Error(`не найдено в каноническом файле: ${what}`);
    return found.join('\n');
}
const table = (sql, name) => extract(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`, 'i'), name);

const DDL = [
    'CREATE EXTENSION IF NOT EXISTS postgis;',
    table(INIT, 'users'),
    table(INIT, 'transformers'),
    table(INIT, 'buildings'),
    table(INIT, 'controllers'),
    table(INIT, 'metrics'),
    table(INIT, 'infrastructure_alerts'),
    table(INIT_UK, 'alert_rules'),
    extract(INIT_UK, /INSERT INTO alert_rules [\s\S]*?ON CONFLICT \(alert_type, severity\) DO NOTHING;/, 'alert_rules seed'),
    read('database/migrations/024_alert_rules_extensions.sql'),
    read('database/migrations/025_alert_verifications.sql'),
    read('database/migrations/026_alert_suppressions.sql'),
    read('database/migrations/027_alert_lifecycle_v2.sql'),
    read('database/migrations/033_alert_verifications_last_checked.sql'),
    read('database/migrations/034_alert_verifications_dispatch.sql'),
    read('database/migrations/041_alert_rules_season_window.sql'),
].join('\n');

// Схема до 048: без новых столбцов и с прежним триггером, который писал в
// last_heartbeat метку устройства на каждый INSERT.
const PRE_048 = `
    ALTER TABLE metrics DROP COLUMN received_at;
    ALTER TABLE controllers DROP COLUMN clock_skew_seconds, DROP COLUMN clock_skew_observed_at;
    CREATE OR REPLACE FUNCTION update_controller_heartbeat() RETURNS TRIGGER AS $$
    BEGIN
        UPDATE public.controllers SET last_heartbeat = NEW.timestamp
        WHERE controller_id = NEW.controller_id;
        RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trig_update_heartbeat AFTER INSERT ON metrics
        FOR EACH ROW EXECUTE FUNCTION update_controller_heartbeat();
`;

const TABLES = ['alert_verifications', 'alert_suppressions', 'infrastructure_alerts', 'alert_rules',
    'metrics', 'controllers', 'buildings', 'transformers', 'users'];

async function dropAll() {
    for (const t of TABLES) await db.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    await db.query('DROP FUNCTION IF EXISTS update_controller_heartbeat()');
}

let buildingId;
let legacyMetricId;

async function newController(serial, status = 'online') {
    const r = await db.query(
        'INSERT INTO controllers (serial_number, building_id, status) VALUES ($1, $2, $3) RETURNING controller_id',
        [serial, buildingId, status]
    );
    return r.rows[0].controller_id;
}

const isoAgo = (sec) => new Date(Date.now() - sec * 1000).toISOString();

// Сэмпл через настоящий вход телеметрии; ждём, пока отработают слушатели алертов.
async function send(serial, agoSec, metrics) {
    const body = { serial_number: serial, metrics };
    if (agoSec !== null) body.timestamp = isoAgo(agoSec);
    const res = await metricService.processTelemetry(body);
    await waitForIdle({ _running: false }, 'telemetry-test');
    return res;
}

async function controllerRow(id) {
    const r = await db.query('SELECT * FROM controllers WHERE controller_id = $1', [id]);
    return r.rows[0];
}

async function leakAlerts(controllerId) {
    const r = await db.query(
        "SELECT alert_id FROM infrastructure_alerts WHERE type = 'LEAK_DETECTED' AND infrastructure_id = $1::text",
        [String(controllerId)]
    );
    return r.rows;
}

const skewWarnings = (spy, controllerId) => spy.mock.calls
    .map((c) => String(c[0]))
    .filter((m) => m.startsWith(`Контроллер ${controllerId}:`) && m.includes('часы'));

beforeAll(async () => {
    await db.init();
    await dropAll();
    await db.query(DDL);
    await db.query(PRE_048);

    const b = await db.query(
        `INSERT INTO buildings (name, address, town, latitude, longitude)
         VALUES ('Дом 1', 'ул. Тестовая, 1', 'Ташкент', 41.31, 69.24) RETURNING building_id`
    );
    buildingId = b.rows[0].building_id;

    // Строка, лежащая в таблице ДО миграции.
    const c = await newController('LEGACY-1');
    const m = await db.query(
        `INSERT INTO metrics (controller_id, timestamp, humidity)
         VALUES ($1, NOW() - INTERVAL '3 days', 40) RETURNING metric_id`,
        [c]
    );
    legacyMetricId = m.rows[0].metric_id;

    await db.query(M048);
}, 60000);

afterAll(async () => {
    await dropAll();
    await db.close();
});

let warnSpy;
beforeEach(() => {
    alertService.activeAlerts.clear();
    alertService.lastChecks.clear();
    warnSpy = jest.spyOn(logger, 'warn');
});
afterEach(() => warnSpy.mockRestore());

describe('[Q-07] миграция 048', () => {
    test('на непустой таблице: старая строка получила received_at, триггер снят', async () => {
        const r = await db.query('SELECT received_at FROM metrics WHERE metric_id = $1', [legacyMetricId]);
        expect(r.rows[0].received_at).toBeInstanceOf(Date);

        const t = await db.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trig_update_heartbeat'");
        expect(t.rows).toHaveLength(0);
    });

    test('повторный прогон безопасен', async () => {
        await expect(db.query(M048)).resolves.toBeDefined();
    });
});

describe('[Q-06] статус контроллера при приёме сэмпла', () => {
    test('offline → online, last_heartbeat — время сервера', async () => {
        const id = await newController('Q06-OFF', 'offline');
        await send('Q06-OFF', 0, { humidity: 40 });

        const row = await controllerRow(id);
        expect(row.status).toBe('online');
        expect(Math.abs(Date.now() - row.last_heartbeat.getTime())).toBeLessThan(30 * 1000);
    });

    test('maintenance, выставленный оператором, не снимается', async () => {
        const id = await newController('Q06-MAINT', 'maintenance');
        await send('Q06-MAINT', 0, { humidity: 40 });

        expect((await controllerRow(id)).status).toBe('maintenance');
    });

    test('last_heartbeat — время приёма, а не метка устройства', async () => {
        const id = await newController('Q06-HB');
        await send('Q06-HB', 0, { humidity: 40 });
        await send('Q06-HB', 3 * 3600, { humidity: 40 });   // досылка 3-часовой давности

        const row = await controllerRow(id);
        expect(Math.abs(Date.now() - row.last_heartbeat.getTime())).toBeLessThan(30 * 1000);
    });
});

describe('[Q-07] живые сэмплы, досылка и ушедшие часы', () => {
    test('исправный контроллер: течь создаёт алерт, как и прежде', async () => {
        const id = await newController('Q07-NORMAL');
        await send('Q07-NORMAL', 15, { leak_sensor: true });
        await send('Q07-NORMAL', null, { leak_sensor: true });

        expect(await leakAlerts(id)).toHaveLength(1);
        const row = await controllerRow(id);
        expect(Math.abs(row.clock_skew_seconds)).toBeLessThanOrEqual(2);
        expect(skewWarnings(warnSpy, id)).toHaveLength(0);
    });

    test('часы отстают на 20 минут: сэмплы хранятся, алерта нет, расхождение видно', async () => {
        const id = await newController('Q07-SLOW');
        await send('Q07-SLOW', 1200, { leak_sensor: true });
        await send('Q07-SLOW', 1170, { leak_sensor: true });
        await send('Q07-SLOW', 1140, { leak_sensor: true });

        const stored = await db.query('SELECT COUNT(*)::int AS n FROM metrics WHERE controller_id = $1', [id]);
        expect(stored.rows[0].n).toBe(3);
        expect(await leakAlerts(id)).toHaveLength(0);

        const row = await controllerRow(id);
        expect(row.clock_skew_seconds).toBeGreaterThanOrEqual(1139);
        expect(row.clock_skew_seconds).toBeLessThanOrEqual(1145);
        // Запись в лог — одна, при пересечении допуска, а не на каждый сэмпл.
        expect(skewWarnings(warnSpy, id)).toHaveLength(1);

        await observability.refresh();
        const text = await observability.registry.metrics();
        expect(text).toMatch(/infrasafe_controllers_clock_skewed\s+1\b/);
    });

    // Мост отстал (повтор после 429, очередь MQTT): авария, доставленная на три
    // минуты позже, — всё ещё авария внутри окна шлюзов и обязана алертить.
    test('течь, доставленная на 3 минуты позже, создаёт алерт', async () => {
        const id = await newController('Q07-LATE');
        await send('Q07-LATE', 200, { leak_sensor: true });
        await send('Q07-LATE', 180, { leak_sensor: true });

        expect(await leakAlerts(id)).toHaveLength(1);
    });

    // Одиночная метка из будущего (+5 мин допускается приёмом) — не довод за
    // ушедшие часы: оценка берёт наименьшее по модулю расхождение.
    test('метка из будущего не закрепляет отрицательное расхождение на окно', async () => {
        const id = await newController('Q07-FUTURE');
        await send('Q07-FUTURE', 0, { humidity: 40 });
        await send('Q07-FUTURE', -290, { humidity: 40 });

        expect(Math.abs((await controllerRow(id)).clock_skew_seconds)).toBeLessThanOrEqual(2);
        expect(skewWarnings(warnSpy, id)).toHaveLength(0);
    });

    test('досылка истории двухчасовой давности: хранится, алерта нет, контроллер не помечен', async () => {
        const id = await newController('Q07-BACKFILL');
        await send('Q07-BACKFILL', 0, { leak_sensor: false });
        for (const ago of [7200, 7170, 7140]) {
            await send('Q07-BACKFILL', ago, { leak_sensor: true });
        }

        const stored = await db.query('SELECT COUNT(*)::int AS n FROM metrics WHERE controller_id = $1', [id]);
        expect(stored.rows[0].n).toBe(4);
        expect(await leakAlerts(id)).toHaveLength(0);
        expect(Math.abs((await controllerRow(id)).clock_skew_seconds)).toBeLessThanOrEqual(2);
        expect(skewWarnings(warnSpy, id)).toHaveLength(0);
    });
});
