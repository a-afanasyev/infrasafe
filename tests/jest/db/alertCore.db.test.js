/**
 * Ядро алертов против НАСТОЯЩЕГО Postgres (аудит 28.11.2026: Q-01, Q-02, Q-03, Q-08).
 *
 * Все четыре дефекта жили там, куда мок БД не дотягивается:
 *   Q-01 — `load_percent` в MV имеет тип NUMERIC, node-pg отдаёт его строкой,
 *          и `checkTransformerLoad` отбрасывал любую загрузку как «нет данных».
 *          Юнит-тесты подставляли числа — и были зелёными.
 *   Q-02 — проверку трансформаторов никто не запускал сам: только промах кэша
 *          при открытии всплывающего окна на карте.
 *   Q-03 — обычный путь `createAlert` не смотрел ни на активное подавление, ни
 *          на ожидающую верификацию того же кортежа.
 *   Q-08 — шлюз устойчивости считал аномальные сэмплы в окне и не замечал
 *          здоровых между ними: два одиночных всплеска давали алерт.
 *
 * DDL берётся из канонических database/init и database/migrations, а не
 * переписывается: типы столбцов MV и индексы — часть проверяемого поведения.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');
const alertService = require('../../../src/services/alertService');
const alertGates = require('../../../src/services/alert/alertGates');
const alertQueries = require('../../../src/services/alert/alertQueries');
const analyticsService = require('../../../src/services/analyticsService');
const powerAnalyticsService = require('../../../src/services/powerAnalyticsService');
const Transformer = require('../../../src/models/Transformer');
const AlertRule = require('../../../src/models/AlertRule');
const AlertSuppression = require('../../../src/models/AlertSuppression');
const cacheService = require('../../../src/services/cacheService');
const { MvRefreshScheduler } = require('../../../src/services/mvRefreshService');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const ROOT = path.join(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const INIT = read('database/init/01_init_database.sql');
const INIT_UK = read('database/init/03_uk_integration.sql');
const M020 = read('database/migrations/020_mv_refresh_definer_wrapper.sql');
const M053 = read('database/migrations/053_transformer_load_phase_voltage.sql');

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
    extract(INIT, /^ALTER TABLE buildings ADD COLUMN IF NOT EXISTS (?:primary|backup)_transformer_id .*$/gm, 'buildings.*_transformer_id'),
    table(INIT, 'controllers'),
    table(INIT, 'metrics'),
    table(INIT, 'infrastructure_alerts'),
    table(INIT_UK, 'alert_rules'),
    extract(INIT_UK, /INSERT INTO alert_rules [\s\S]*?ON CONFLICT \(alert_type, severity\) DO NOTHING;/, 'alert_rules seed'),
    read('database/migrations/024_alert_rules_extensions.sql'),
    read('database/migrations/025_alert_verifications.sql'),
    read('database/migrations/026_alert_suppressions.sql'),
    read('database/migrations/027_alert_lifecycle_v2.sql'),
    extract(read('database/migrations/029_alert_rule_changes.sql'), /CREATE TABLE IF NOT EXISTS alert_rule_changes \([\s\S]*?\n\);/, 'alert_rule_changes'),
    read('database/migrations/033_alert_verifications_last_checked.sql'),
    read('database/migrations/034_alert_verifications_dispatch.sql'),
    read('database/migrations/041_alert_rules_season_window.sql'),
    extract(M053, /CREATE MATERIALIZED VIEW mv_transformer_load_realtime AS[\s\S]*?GROUP BY[^;]*;/, 'mv_transformer_load_realtime'),
    extract(M053, /CREATE UNIQUE INDEX idx_mv_transformer_load_id[\s\S]*?;/, 'idx_mv_transformer_load_id'),
    extract(M020, /CREATE OR REPLACE FUNCTION public\.refresh_mv_transformer_load\(\)[\s\S]*?\$\$;/, 'refresh_mv_transformer_load'),
].join('\n');

const TABLES = ['alert_verifications', 'alert_suppressions', 'infrastructure_alerts', 'alert_rule_changes', 'alert_rules',
    'metrics', 'controllers', 'buildings', 'transformers', 'users'];

async function dropAll() {
    await db.query('DROP MATERIALIZED VIEW IF EXISTS mv_transformer_load_realtime CASCADE');
    await db.query('DROP FUNCTION IF EXISTS public.refresh_mv_transformer_load()');
    for (const t of TABLES) await db.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
}

let transformerId;
let buildingId;

async function newController(serial) {
    const r = await db.query(
        `INSERT INTO controllers (serial_number, building_id, status) VALUES ($1, $2, 'online') RETURNING controller_id`,
        [serial, buildingId]
    );
    return r.rows[0].controller_id;
}

// Сэмпл, отстоящий от NOW() на `agoSec` секунд.
async function sample(controllerId, agoSec, cols) {
    const names = Object.keys(cols);
    const params = names.map((_, i) => `$${i + 3}`);
    await db.query(
        `INSERT INTO metrics (controller_id, timestamp${names.map((n) => `, ${n}`).join('')})
         VALUES ($1, NOW() - ($2::int * INTERVAL '1 second')${params.map((p) => `, ${p}`).join('')})`,
        [controllerId, agoSec, ...names.map((n) => cols[n])]
    );
}

async function alertRows(type, infraType, infraId) {
    const r = await db.query(
        `SELECT alert_id, status FROM infrastructure_alerts
         WHERE type = $1 AND infrastructure_type = $2 AND infrastructure_id = $3::text ORDER BY alert_id`,
        [type, infraType, String(infraId)]
    );
    return r.rows;
}

beforeAll(async () => {
    await db.init();
    await dropAll();
    await db.query(DDL);

    const tr = await db.query(
        `INSERT INTO transformers (name, power_kva, voltage_kv) VALUES ('ТП-перегруз', 57.5, 10) RETURNING transformer_id`
    );
    transformerId = tr.rows[0].transformer_id;
    const b = await db.query(
        `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id)
         VALUES ('Дом 1', 'ул. Тестовая, 1', 'Ташкент', 41.31, 69.24, $1) RETURNING building_id`,
        [transformerId]
    );
    buildingId = b.rows[0].building_id;
}, 60000);

afterAll(async () => {
    await dropAll();
    await db.close();
});

beforeEach(() => {
    alertService.activeAlerts.clear();
    alertService.lastChecks.clear();
});

describe('[Q-01/Q-02] перегрузка трансформатора по данным MV', () => {
    test('метрики → тик обновления MV → создан алерт о перегрузке', async () => {
        const c = await newController('Q01-1');
        // 3 × 80 А = 240 А; 240 × 0.23 / 57.5 кВА × 100 = 96 % ≥ порога CRITICAL (95).
        // [R-02] Два сэмпла: одиночный выброс алерта больше не даёт.
        await sample(c, 90, { amperage_ph1: 80, amperage_ph2: 80, amperage_ph3: 80 });
        await sample(c, 30, { amperage_ph1: 80, amperage_ph2: 80, amperage_ph3: 80 });

        await new MvRefreshScheduler()._tick();

        const row = await Transformer.getLoadAnalytics(transformerId);
        expect(typeof row.load_percent).toBe('number');
        expect(row.load_percent).toBeCloseTo(96, 5);

        const rows = await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', transformerId);
        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe('active');
    });
});

describe('[Q-03] обычный путь createAlert уважает верификацию и подавление', () => {
    const ORIG_FLAG = process.env.ALERT_VERIFICATION_ENABLED;
    afterAll(() => {
        if (ORIG_FLAG === undefined) delete process.env.ALERT_VERIFICATION_ENABLED;
        else process.env.ALERT_VERIFICATION_ENABLED = ORIG_FLAG;
    });

    test('алерт в resolved_verifying: новый сэмпл течи не создаёт второго алерта, переоткрытие — создаёт', async () => {
        const c = await newController('Q03-verify');
        await sample(c, 30, { leak_sensor: true });
        await sample(c, 0, { leak_sensor: true });

        const first = await alertService.createAlert(alertService._buildLeakAlertData(c));
        expect(first).not.toBeNull();

        process.env.ALERT_VERIFICATION_ENABLED = 'true';
        await alertService.resolveAlert(first.alert_id, null);
        const resolvedAt = new Date();
        expect((await alertRows('LEAK_DETECTED', 'controller', c))[0].status).toBe('resolved_verifying');

        await sample(c, 0, { leak_sensor: true });
        const again = await alertService.createAlert(alertService._buildLeakAlertData(c));
        expect(again).toBeNull();
        expect(await alertRows('LEAK_DETECTED', 'controller', c)).toHaveLength(1);

        // Переоткрытие идёт через verify-режим (sinceTimestamp) и обязано пройти.
        const rule = await AlertRule.findByTypeAndSeverity('LEAK_DETECTED', 'CRITICAL');
        const since = new Date(resolvedAt.getTime() - 60 * 1000);
        const reopened = await alertService.createAlert(
            { ...alertService._buildLeakAlertData(c), reopen_chain_id: '00000000-0000-4000-8000-000000000001', reopen_sequence: 2 },
            { sinceTimestamp: since, ruleSnapshot: rule }
        );
        expect(reopened).not.toBeNull();
        expect(await alertRows('LEAK_DETECTED', 'controller', c)).toHaveLength(2);
    });

    test('активное подавление глушит новый алерт того же кортежа', async () => {
        const c = await newController('Q03-suppress');
        await sample(c, 30, { leak_sensor: true });
        await sample(c, 0, { leak_sensor: true });
        await AlertSuppression.create({
            infrastructure_type: 'controller', infrastructure_id: c, alert_type: 'LEAK_DETECTED',
            duration_hours: 1, reason: 'faulty_sensor'
        });

        const created = await alertService.createAlert(alertService._buildLeakAlertData(c));

        expect(created).toBeNull();
        expect(await alertRows('LEAK_DETECTED', 'controller', c)).toHaveLength(0);
    });

    test('нечисловой infrastructure_id не роняет проверку (в тех таблицах id — INTEGER)', async () => {
        // Тип с правилом — иначе до проверки дело не дойдёт; не-controller —
        // шлюз устойчивости для него fail-open.
        const created = await alertService.createAlert({
            type: 'LEAK_DETECTED', severity: 'CRITICAL', infrastructure_type: 'water_source',
            infrastructure_id: 'ws-abc', message: 'текстовый идентификатор', data: {}
        });

        expect(created).not.toBeNull();
    });
});

describe('[Q-08] шлюз устойчивости меряет непрерывную аварию', () => {
    const cases = [
        ['LEAK_DETECTED', 'CRITICAL', { leak_sensor: true }, { leak_sensor: false }],
        ['HEATING_FAILURE', 'CRITICAL', { hot_water_in_temp: 20 }, { hot_water_in_temp: 60 }],
        ['VOLTAGE_ANOMALY', 'WARNING',
            { electricity_ph1: 170, electricity_ph2: 220, electricity_ph3: 220 },
            { electricity_ph1: 220, electricity_ph2: 220, electricity_ph3: 220 }],
    ];

    test.each(cases)('%s: два одиночных всплеска со здоровыми между ними — отказ', async (type, severity, bad, good) => {
        const c = await newController(`Q08-blip-${type}`);
        await sample(c, 540, bad);
        await sample(c, 300, good);
        // [R-04] Для течи одиночный здоровый сэмпл терпим — всплески разделяют два.
        if (type === 'LEAK_DETECTED') await sample(c, 200, good);
        await sample(c, 0, bad);
        const rule = { min_persistence_seconds: 60 };

        const res = await alertGates.checkPersistenceGate(
            { type, severity, infrastructure_type: 'controller', infrastructure_id: c }, rule
        );

        expect(res.allowed).toBe(false);
    });

    test.each(cases)('%s: непрерывная авария дольше порога — пропуск', async (type, severity, bad, good) => {
        const c = await newController(`Q08-hold-${type}`);
        await sample(c, 400, good);
        await sample(c, 120, bad);
        await sample(c, 60, bad);
        await sample(c, 0, bad);
        const rule = { min_persistence_seconds: 60 };

        const res = await alertGates.checkPersistenceGate(
            { type, severity, infrastructure_type: 'controller', infrastructure_id: c }, rule
        );

        expect(res.allowed).toBe(true);
    });
});

// ─── Вторая проверка 29.11 (R-01…R-09) ─────────────────────────────────────

// Три фазы, в сумме ровно `a` (столбцы numeric(6,2) — a/3 округлилось бы).
const AMPS = (a) => {
    const third = Math.round((a / 3) * 100) / 100;
    return { amperage_ph1: Math.round((a - 2 * third) * 100) / 100, amperage_ph2: third, amperage_ph3: third };
};

// [U-01] При 230 В на фазу 3 × 400 А дают на такой мощности ровно 96 %.
const KVA = 287.5;

// Свой трансформатор на каждый тест: загрузка — сумма по всем его контроллерам.
async function newFeeder(tag, kva, nBuildings) {
    const tr = await db.query(
        'INSERT INTO transformers (name, power_kva, voltage_kv) VALUES ($1, $2, 10) RETURNING transformer_id',
        [`ТП-${tag}`, kva]
    );
    const tid = tr.rows[0].transformer_id;
    const controllers = [];
    for (let i = 0; i < nBuildings; i++) {
        const b = await db.query(
            `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id)
             VALUES ($1, 'ул. Тестовая', 'Ташкент', 41.31, 69.24, $2) RETURNING building_id`,
            [`${tag}-дом-${i}`, tid]
        );
        const c = await db.query(
            `INSERT INTO controllers (serial_number, building_id, status) VALUES ($1, $2, 'online') RETURNING controller_id`,
            [`${tag}-c${i}`, b.rows[0].building_id]
        );
        controllers.push(c.rows[0].controller_id);
    }
    return { tid, controllers };
}

async function eachSample(controllers, agoSec, amps) {
    for (const c of controllers) await sample(c, agoSec, AMPS(amps));
}

const window15 = () => new Date(Date.now() - 15 * 60 * 1000);

const V230 = { electricity_ph1: 230, electricity_ph2: 230, electricity_ph3: 230 };

describe('[R-01] загрузка трансформатора — сумма по домам', () => {
    test('[U-01/U-05/U-06] три дома по 400 А под 500 кВА — 276 кВА = 55,2 %: MV, текущая загрузка, карта и прогноз сходятся', async () => {
        const { tid, controllers } = await newFeeder('R01', 500, 3);
        await eachSample(controllers, 90, 400);
        for (const c of controllers) await sample(c, 30, { ...AMPS(400), ...V230 });
        // Замолчавший контроллер не разбавляет сумму.
        const silent = await db.query(
            `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id)
             VALUES ('R01-тихий', 'ул. Тестовая', 'Ташкент', 41.31, 69.24, $1) RETURNING building_id`, [tid]);
        await db.query(`INSERT INTO controllers (serial_number, building_id, status) VALUES ('R01-silent', $1, 'online')`,
            [silent.rows[0].building_id]);
        // Дом, у которого этот трансформатор только РЕЗЕРВНЫЙ, питается от
        // основного — его ток сюда не идёт.
        const other = await db.query(
            `INSERT INTO transformers (name, power_kva, voltage_kv) VALUES ('ТП-R01-основной', 500, 10) RETURNING transformer_id`);
        const backup = await db.query(
            `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id, backup_transformer_id)
             VALUES ('R01-резерв', 'ул. Тестовая', 'Ташкент', 41.31, 69.24, $1, $2) RETURNING building_id`,
            [other.rows[0].transformer_id, tid]);
        const bc = await db.query(
            `INSERT INTO controllers (serial_number, building_id, status) VALUES ('R01-backup', $1, 'online') RETURNING controller_id`,
            [backup.rows[0].building_id]);
        await sample(bc.rows[0].controller_id, 30, { ...AMPS(400), ...V230 });

        await db.query('SELECT public.refresh_mv_transformer_load()');
        const mv = await Transformer.getLoadAnalytics(tid);
        expect(mv.load_percent).toBeCloseTo(55.2, 5);
        expect(mv.avg_total_amperage).toBeCloseTo(1200, 5);

        const current = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(current.load_percent).toBeCloseTo(55.2, 5);

        // Карта: дом на резерве виден в счётчике, но не в нагрузке.
        const map = await powerAnalyticsService.getTransformerPower(tid);
        expect(Number(map.load_percent)).toBeCloseTo(55.2, 1);
        expect(map.buildings_count).toBe(5);

        const forecast = await analyticsService.getPeakLoadForecast(tid, 1);
        expect(Number(forecast.historical_data[0].avg_amperage)).toBeCloseTo(1200, 5);
    });

    test('у трансформатора без метрик загрузка в MV — 0, а не NULL (как прежде)', async () => {
        const { tid } = await newFeeder('R01-empty', 500, 1);
        await db.query('SELECT public.refresh_mv_transformer_load()');
        const mv = await Transformer.getLoadAnalytics(tid);
        expect(mv.load_percent).toBe(0);
        expect(mv.recent_metrics_count).toBe(0);
    });
});

describe('[R-02/R-07] обычный путь решает по текущей загрузке', () => {
    test('перегрузка → алерт; после закрытия свежие здоровые сэмплы при высоком среднем — нового алерта нет', async () => {
        const { tid, controllers } = await newFeeder('R02', KVA, 3);
        for (const ago of [400, 340, 280, 220, 160, 100]) await eachSample(controllers, ago, 500);

        const created = await alertService.checkTransformerLoad(tid);
        expect(created).not.toBeNull();
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(1);

        await alertService.resolveAlert(created.alert_id, null);
        alertService.lastChecks.clear();
        await eachSample(controllers, 30, 30);
        await eachSample(controllers, 0, 30);

        // Среднее за сутки всё ещё выше порога — именно на нём стенд и переоткрывал.
        await db.query('SELECT public.refresh_mv_transformer_load()');
        expect((await Transformer.getLoadAnalytics(tid)).load_percent).toBeGreaterThan(85);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        const all = [
            ...await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid),
            ...await alertRows('TRANSFORMER_OVERLOAD', 'transformer', tid),
        ];
        expect(all).toHaveLength(1);
    });

    test('только устаревшие сэмплы (старше окна) — алерта нет', async () => {
        const { tid, controllers } = await newFeeder('R02-stale', KVA, 3);
        await eachSample(controllers, 1300, 500);
        await eachSample(controllers, 1200, 500);
        await db.query('SELECT public.refresh_mv_transformer_load()');
        expect((await Transformer.getLoadAnalytics(tid)).load_percent).toBe(100);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(0);
    });

    test('одиночный выброс — алерта нет', async () => {
        const { tid, controllers } = await newFeeder('R02-spike', KVA, 3);
        await eachSample(controllers, 120, 100);
        await eachSample(controllers, 60, 100);
        await eachSample(controllers, 0, 500);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(0);
    });

    test('[R-07] здоровая проверка не взводит cooldown: перегрузка на следующем тике даёт алерт', async () => {
        const { tid, controllers } = await newFeeder('R07', KVA, 3);
        await eachSample(controllers, 200, 100);
        await eachSample(controllers, 140, 100);
        expect(await alertService.checkTransformerLoad(tid)).toBeNull();

        await eachSample(controllers, 60, 500);
        await eachSample(controllers, 0, 500);
        expect(await alertService.checkTransformerLoad(tid)).not.toBeNull();
    });

    // На стенде «Создан алерт» и «Проверено 4, создано 0» шли в одном тике:
    // промах кэша в analyticsService.getTransformerLoad публиковал
    // TRANSFORMER_CHECK, и вторая параллельная проверка создавала алерт, а
    // первая получала дубль (23505) и не считала его. Путь создания теперь один.
    test('[R-09] checkAllTransformers считает созданный алерт, проверка идёт один раз', async () => {
        const { tid, controllers } = await newFeeder('R09', KVA, 3);
        await eachSample(controllers, 90, 500);
        await eachSample(controllers, 30, 500);

        await db.query('SELECT public.refresh_mv_transformer_load()');
        await cacheService.clearAll(); // список трансформаторов кэшируется на 2 минуты
        const spy = jest.spyOn(alertService, 'checkTransformerLoad');
        const res = await alertService.checkAllTransformers();
        await new Promise((r) => setImmediate(r));
        const forTid = spy.mock.calls.filter(([id]) => String(id) === String(tid));
        spy.mockRestore();

        const rows = await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid);
        expect(rows).toHaveLength(1);
        expect(res.alerts.map((a) => a.alert_id)).toContain(rows[0].alert_id);
        expect(forTid).toHaveLength(1);
    });
});

describe('[R-03/R-08] глушение по семейству типов и по lease', () => {
    const ORIG_FLAG = process.env.ALERT_VERIFICATION_ENABLED;
    afterAll(() => {
        if (ORIG_FLAG === undefined) delete process.env.ALERT_VERIFICATION_ENABLED;
        else process.env.ALERT_VERIFICATION_ENABLED = ORIG_FLAG;
    });

    test('CRITICAL на верификации: загрузка в зоне WARNING не даёт обычного алерта, переоткрытие верификатора — даёт', async () => {
        const { tid, controllers } = await newFeeder('R03', KVA, 3);
        await eachSample(controllers, 200, 500);
        await eachSample(controllers, 140, 500);
        const critical = await alertService.checkTransformerLoad(tid);
        expect(critical).not.toBeNull();

        process.env.ALERT_VERIFICATION_ENABLED = 'true';
        await alertService.resolveAlert(critical.alert_id, null);
        expect((await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid))[0].status).toBe('resolved_verifying');
        const observationSince = new Date(Date.now() - 5000);

        // 3 × 375 А × 0.23 / 287.5 = 90 % — зона WARNING; два сэмпла на контроллер
        // после закрытия, разнесённые больше чем на min_persistence (60 с у WARNING)
        // нельзя без ожидания, поэтому старый сэмпл WARNING лежит до закрытия.
        await eachSample(controllers, 70, 375);
        await eachSample(controllers, 0, 375);
        alertService.lastChecks.clear();
        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(await alertRows('TRANSFORMER_OVERLOAD', 'transformer', tid)).toHaveLength(0);

        const verify = await alertService.checkTransformerLoad(tid, {
            bypassCooldown: true,
            reopenContext: {
                chainId: '00000000-0000-4000-8000-000000000003', sequence: 2,
                previousAlertId: critical.alert_id, previousUkRequestNumber: null, observationSince,
            },
        });
        expect(verify.checked).toBe(true);
        expect(verify.alert).not.toBeNull();
        expect(await alertRows('TRANSFORMER_OVERLOAD', 'transformer', tid)).toHaveLength(1);
    });

    async function leakController(serial) {
        const c = await newController(serial);
        await sample(c, 30, { leak_sensor: true });
        await sample(c, 0, { leak_sensor: true });
        const a = await db.query(
            `INSERT INTO infrastructure_alerts (type, infrastructure_id, infrastructure_type, severity, message, status)
             VALUES ('LEAK_DETECTED', $1::text, 'controller', 'CRITICAL', 'прежний', 'resolved_verifying') RETURNING alert_id`,
            [String(c)]
        );
        return { c, alertId: a.rows[0].alert_id };
    }
    async function verification(alertId, c, windowSec, leaseSec) {
        await db.query(
            `INSERT INTO alert_verifications (original_alert_id, reopen_chain_id, infrastructure_type, infrastructure_id,
                 alert_type, run_at, window_until, dispatch_lease_until)
             VALUES ($1, '00000000-0000-4000-8000-0000000000aa', 'controller', $2, 'LEAK_DETECTED',
                     NOW() - INTERVAL '10 minutes',
                     NOW() + ($3::int * INTERVAL '1 second'), NOW() + ($4::int * INTERVAL '1 second'))`,
            [alertId, c, windowSec, leaseSec]
        );
    }

    test('[R-08] окно истекло, lease жив — кортеж заглушён', async () => {
        const { c, alertId } = await leakController('R08-lease');
        await verification(alertId, c, -60, 120);

        expect(await alertService.createAlert(alertService._buildLeakAlertData(c))).toBeNull();
    });

    test('[R-08] окно и lease истекли — кортеж свободен', async () => {
        const { c, alertId } = await leakController('R08-free');
        await verification(alertId, c, -60, -60);

        expect(await alertService.createAlert(alertService._buildLeakAlertData(c))).not.toBeNull();
    });
});

describe('[R-21] подавление глушит точный тип, верификация — семейство', () => {
    const suppress = (tid, alertType) => AlertSuppression.create({
        infrastructure_type: 'transformer', infrastructure_id: tid, alert_type: alertType,
        duration_hours: 24, reason: 'planned_maintenance'
    });

    test('подавлен OVERLOAD, загрузка ≥ критической → CRITICAL создаётся', async () => {
        const { tid, controllers } = await newFeeder('R21-warn', KVA, 3);
        await eachSample(controllers, 200, 500);
        await eachSample(controllers, 140, 500);
        await suppress(tid, 'TRANSFORMER_OVERLOAD');

        expect(await alertService.checkTransformerLoad(tid)).not.toBeNull();
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(1);
    });

    test('подавлен CRITICAL → CRITICAL заглушён', async () => {
        const { tid, controllers } = await newFeeder('R21-crit', KVA, 3);
        await eachSample(controllers, 200, 500);
        await eachSample(controllers, 140, 500);
        await suppress(tid, 'TRANSFORMER_CRITICAL_OVERLOAD');

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(0);
    });
});

describe('[R-22/R-23] неполная сумма загрузки не выдаётся за здоровую', () => {
    const metrics = require('../../../src/observability/metrics');
    let outcomes;
    beforeEach(() => {
        outcomes = jest.spyOn(metrics, 'recordAlertCheck');
    });
    afterEach(() => outcomes.mockRestore());
    const outcomesFor = () => outcomes.mock.calls
        .filter(([type]) => type === 'TRANSFORMER_OVERLOAD').map(([, o]) => o);
    const verify = (tid) => alertService.checkTransformerLoad(tid, {
        bypassCooldown: true,
        reopenContext: {
            chainId: '00000000-0000-4000-8000-000000000022', sequence: 2,
            previousAlertId: null, previousUkRequestNumber: null,
            observationSince: new Date(Date.now() - 5 * 60 * 1000),
        },
    });

    // Три дома, у всех есть история за сутки; `silent` последних в окне не прислал.
    async function feeder(tag, amps, silent) {
        const f = await newFeeder(tag, KVA, 3);
        await eachSample(f.controllers, 3600, amps);
        await eachSample(f.controllers.slice(silent), 90, amps);
        await eachSample(f.controllers.slice(silent), 30, amps);
        return f;
    }

    test('3 × 400 А на 287,5 кВА, один замолчал: 64 % — не «здоров», verify не может заключить', async () => {
        const { tid } = await feeder('R22-silent', 400, 1);

        const load = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(load.load_percent).toBeCloseTo(64, 5);
        expect(load.expected_controllers).toBe(3);
        expect(load.contributing_controllers).toBe(2);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(outcomesFor()).toEqual(['incomplete']);
        expect(await verify(tid)).toEqual({ checked: false, alert: null });
    });

    test('двое прислали и уже выше порога — алерт создаётся (сумма — нижняя граница)', async () => {
        const { tid } = await feeder('R22-lower', 600, 1);

        const created = await alertService.checkTransformerLoad(tid);
        expect(created).not.toBeNull();
        expect(created.data.active_controllers).toBe(2);
        expect(await alertRows('TRANSFORMER_CRITICAL_OVERLOAD', 'transformer', tid)).toHaveLength(1);
    });

    test('все прислали: 96 % — алерт, как прежде', async () => {
        const { tid } = await feeder('R22-all', 400, 0);

        const load = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(load.expected_controllers).toBe(3);
        expect(load.contributing_controllers).toBe(3);
        const created = await alertService.checkTransformerLoad(tid);
        expect(created).not.toBeNull();
        expect(created.data.active_controllers).toBe(3);
    });

    test('все прислали, загрузка низкая — здоров: verify checked:true, исход «healthy»', async () => {
        const { tid } = await feeder('R22-healthy', 100, 0);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(await verify(tid)).toEqual({ checked: true, alert: null });
        expect(outcomesFor()).toEqual(['healthy', 'healthy']);
    });

    test('дом, для которого трансформатор только РЕЗЕРВНЫЙ, не входит ни в expected, ни в contributing', async () => {
        const { tid } = await feeder('R22-backup', 400, 0);
        const other = await db.query(
            `INSERT INTO transformers (name, power_kva, voltage_kv) VALUES ('ТП-R22-основной', 500, 10) RETURNING transformer_id`);
        const b = await db.query(
            `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id, backup_transformer_id)
             VALUES ('R22-резерв', 'ул. Тестовая', 'Ташкент', 41.31, 69.24, $1, $2) RETURNING building_id`,
            [other.rows[0].transformer_id, tid]);
        const c = await db.query(
            `INSERT INTO controllers (serial_number, building_id, status) VALUES ('R22-backup-c', $1, 'online') RETURNING controller_id`,
            [b.rows[0].building_id]);
        for (const ago of [3600, 90, 30]) await sample(c.rows[0].controller_id, ago, AMPS(400));

        const load = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(load.expected_controllers).toBe(3);
        expect(load.contributing_controllers).toBe(3);
        expect(load.load_percent).toBeCloseTo(96, 5);
    });

    test('режим удержания: contributing — только контроллеры с парой сэмплов, expected — все не в обслуживании', async () => {
        const { tid, controllers } = await newFeeder('R22-hold', KVA, 3);
        await eachSample(controllers, 3600, 400);
        await eachSample(controllers.slice(0, 2), 200, 400);
        await eachSample(controllers.slice(0, 2), 100, 400);
        await eachSample(controllers, 30, 400); // у третьего — одиночный сэмпл, пары нет

        const held = await alertQueries.getTransformerLoadSince(tid, new Date(Date.now() - 960 * 1000), 60);
        expect(held.expected_controllers).toBe(3);
        expect(held.contributing_controllers).toBe(2);
        expect(held.load_percent).toBeCloseTo(64, 5);
    });

    test('[R-25] контроллер молчит больше суток — сумма всё равно неполная', async () => {
        const { tid, controllers } = await newFeeder('R25-silent', KVA, 3);
        await sample(controllers[2], 2 * 86400, AMPS(400)); // последний ток — двое суток назад
        await eachSample(controllers.slice(0, 2), 90, 100);
        await eachSample(controllers.slice(0, 2), 30, 100);

        const load = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(load.expected_controllers).toBe(3);
        expect(load.contributing_controllers).toBe(2);
        expect(await verify(tid)).toEqual({ checked: false, alert: null });
        expect(outcomesFor()).toEqual(['incomplete']);
    });

    test('[R-25] контроллер в обслуживании (maintenance) не ожидается', async () => {
        const { tid, controllers } = await newFeeder('R25-maint', KVA, 3);
        await db.query(`UPDATE controllers SET status = 'maintenance' WHERE controller_id = $1`, [controllers[2]]);
        await eachSample(controllers.slice(0, 2), 90, 100);
        await eachSample(controllers.slice(0, 2), 30, 100);

        const load = await alertQueries.getTransformerLoadSince(tid, window15());
        expect(load.expected_controllers).toBe(2);
        expect(load.contributing_controllers).toBe(2);
    });

    test('ни одного сэмпла в окне — исход «no_data»', async () => {
        const { tid } = await feeder('R22-dead', 400, 3);

        expect(await alertService.checkTransformerLoad(tid)).toBeNull();
        expect(outcomesFor()).toEqual(['no_data']);
    });
});

describe('[U-04] выключенное правило не снимает фильтры', () => {
    const setEnabled = (on) => db.query("UPDATE alert_rules SET enabled = $1 WHERE alert_type = 'LEAK_DETECTED'", [on]);
    afterEach(() => setEnabled(true));

    test('одиночный выброс датчика — ни одного алерта', async () => {
        await setEnabled(false);
        const c = await newController('U04-spike');
        await sample(c, 0, { leak_sensor: true });

        expect(await alertService.createAlert(alertService._buildLeakAlertData(c))).toBeNull();
        expect(await alertRows('LEAK_DETECTED', 'controller', c)).toHaveLength(0);
    });

    test('подавление действует, устойчивая авария без подавления — алерт есть', async () => {
        await setEnabled(false);
        const c = await newController('U04-held');
        for (const ago of [120, 60, 0]) await sample(c, ago, { leak_sensor: true });
        const mute = await db.query(
            `INSERT INTO alert_suppressions (infrastructure_type, infrastructure_id, alert_type, suppress_until, reason)
             VALUES ('controller', $1, 'LEAK_DETECTED', NOW() + INTERVAL '1 hour', 'faulty_sensor') RETURNING *`, [c]);
        expect(await alertService.createAlert(alertService._buildLeakAlertData(c))).toBeNull();

        await db.query('DELETE FROM alert_suppressions WHERE infrastructure_id = $1', [mute.rows[0].infrastructure_id]);
        expect(await alertService.createAlert(alertService._buildLeakAlertData(c))).not.toBeNull();
    });
});

describe('[U-15] правка правила и журнал — одна транзакция', () => {
    const rule = async () => (await db.query("SELECT * FROM alert_rules WHERE alert_type = 'LEAK_DETECTED' AND severity = 'CRITICAL'")).rows[0];

    test('журнал не записался — правило не изменилось', async () => {
        const before = await rule();
        const ghost = 999999; // такого пользователя нет: вставка в журнал падает (FK)

        await expect(AlertRule.update(before.id, { min_persistence_seconds: 77 }, ghost)).rejects.toThrow();
        await expect(AlertRule.toggleEnabled(before.id, !before.enabled, ghost)).rejects.toThrow();

        expect(await rule()).toEqual(before);
    });

    test('обычная правка — и правило, и строка журнала', async () => {
        const before = await rule();
        const { changes } = await AlertRule.update(before.id, { min_persistence_seconds: before.min_persistence_seconds + 1 });

        expect(changes).toHaveLength(1);
        expect((await rule()).min_persistence_seconds).toBe(before.min_persistence_seconds + 1);
        await AlertRule.update(before.id, { min_persistence_seconds: before.min_persistence_seconds });
    });
});

describe('[R-04] течь терпит одиночный здоровый сэмпл; напряжение и отопление — нет', () => {
    const gate = (type, severity, c, since) => alertGates.checkPersistenceGate(
        { type, severity, infrastructure_type: 'controller', infrastructure_id: c },
        { min_persistence_seconds: 10 }, since
    );
    const leak = async (serial, series) => {
        const c = await newController(serial);
        for (const [ago, v] of series) await sample(c, ago, { leak_sensor: v });
        return c;
    };

    test('течь: да / нет / да — алерт', async () => {
        const c = await leak('R04-flap', [[120, true], [60, false], [0, true]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c)).allowed).toBe(true);
    });

    test('течь: да / нет / да / нет / да — алерт', async () => {
        const c = await leak('R04-flap5', [[240, true], [180, false], [120, true], [60, false], [0, true]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c)).allowed).toBe(true);
    });

    test('течь: одиночное «да» — отказ', async () => {
        const c = await leak('R04-single', [[120, false], [60, false], [0, true]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c)).allowed).toBe(false);
    });

    test('течь: нет / да / нет — отказ', async () => {
        const c = await leak('R04-mid', [[120, false], [60, true], [0, false]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c)).allowed).toBe(false);
    });

    test('течь: да / нет / нет / да — отказ (два здоровых подряд рвут аварию)', async () => {
        const c = await leak('R04-break', [[180, true], [120, false], [60, false], [0, true]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c)).allowed).toBe(false);
    });

    test('течь, verify-режим: да / нет / да — по-прежнему отказ (переоткрытие не легче)', async () => {
        const c = await leak('R04-verify', [[120, true], [60, false], [0, true]]);
        expect((await gate('LEAK_DETECTED', 'CRITICAL', c, new Date(Date.now() - 600 * 1000))).allowed).toBe(false);
    });

    test.each([
        ['VOLTAGE_ANOMALY', 'WARNING', { electricity_ph1: 170, electricity_ph2: 220, electricity_ph3: 220 },
            { electricity_ph1: 220, electricity_ph2: 220, electricity_ph3: 220 }],
        ['HEATING_FAILURE', 'CRITICAL', { hot_water_in_temp: 20 }, { hot_water_in_temp: 60 }],
    ])('%s: плохо / хорошо / плохо — отказ (строгая непрерывность)', async (type, severity, bad, good) => {
        const c = await newController(`R04-strict-${type}`);
        await sample(c, 120, bad);
        await sample(c, 60, good);
        await sample(c, 0, bad);
        expect((await gate(type, severity, c)).allowed).toBe(false);
    });
});

describe('шлюз CRITICAL-напряжения на живом Postgres', () => {
    const gate = (c, since) => alertGates.checkPersistenceGate(
        { type: 'VOLTAGE_ANOMALY', severity: 'CRITICAL', infrastructure_type: 'controller', infrastructure_id: c },
        { min_persistence_seconds: 10 }, since
    );
    const cases = [
        ['фаза вне критической полосы', { electricity_ph1: 170, electricity_ph2: 220, electricity_ph3: 220 }, true],
        ['две фазы вне рабочей полосы', { electricity_ph1: 195, electricity_ph2: 195, electricity_ph3: 220 }, true],
        ['одна фаза вне рабочей полосы', { electricity_ph1: 195, electricity_ph2: 220, electricity_ph3: 220 }, false],
        ['фаза NULL, другая вне критической', { electricity_ph1: null, electricity_ph2: 270, electricity_ph3: 220 }, true],
    ];
    test.each(cases)('%s → allowed=%s (обычный и verify-путь)', async (label, v, expected) => {
        const c = await newController(`VCRIT-${label}`);
        await sample(c, 300, { electricity_ph1: 220, electricity_ph2: 220, electricity_ph3: 220 });
        await sample(c, 60, v);
        await sample(c, 0, v);
        expect((await gate(c)).allowed).toBe(expected);
        expect((await gate(c, new Date(Date.now() - 600 * 1000))).allowed).toBe(expected);
    });
});
