/**
 * [R-29] `archive_daily_analytics()` против НАСТОЯЩЕГО Postgres.
 *
 * `analytics_history` секционирована по `analysis_date`, но секции заводит
 * только init — на месяц bootstrap'а и предыдущий. Новых никто не создаёт,
 * поэтому первая же вставка за дату вне них падала «no partition of relation
 * "analytics_history" found for row». Миграция 052 добавляет секцию DEFAULT.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const ROOT = path.join(__dirname, '../../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const INIT = read('database/init/01_init_database.sql');
const M053 = read('database/migrations/053_transformer_load_phase_voltage.sql');
const M052 = read('database/migrations/052_analytics_history_default_partition.sql');

function extract(sql, re, what) {
    const found = sql.match(re);
    if (!found || !found.length) throw new Error(`не найдено в каноническом файле: ${what}`);
    return found.join('\n');
}
const table = (name) => extract(INIT, new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\)[^;]*;`, 'i'), name);

// Схема ДО миграции 052: родитель и две секции bootstrap'а.
const DDL = [
    'CREATE EXTENSION IF NOT EXISTS postgis;',
    table('transformers'),
    table('buildings'),
    extract(INIT, /^ALTER TABLE buildings ADD COLUMN IF NOT EXISTS (?:primary|backup)_transformer_id .*$/gm, 'buildings.*_transformer_id'),
    table('controllers'),
    table('metrics'),
    table('logs'),
    table('analytics_history'),
    extract(INIT, /CREATE TABLE IF NOT EXISTS analytics_history_(?:current|prev)[\s\S]*?;/g, 'analytics_history partitions'),
    extract(M053, /CREATE MATERIALIZED VIEW mv_transformer_load_realtime AS[\s\S]*?GROUP BY[^;]*;/, 'mv_transformer_load_realtime'),
    extract(INIT, /CREATE OR REPLACE FUNCTION archive_daily_analytics\(\)[\s\S]*?\$\$ LANGUAGE plpgsql;/, 'archive_daily_analytics'),
].join('\n');

async function dropAll() {
    await db.query('DROP MATERIALIZED VIEW IF EXISTS mv_transformer_load_realtime CASCADE');
    await db.query('DROP FUNCTION IF EXISTS archive_daily_analytics()');
    for (const t of ['analytics_history', 'logs', 'metrics', 'controllers', 'buildings', 'transformers']) {
        await db.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    }
}

beforeAll(async () => {
    await db.init();
    await dropAll();
    await db.query(DDL);

    const tr = await db.query(`INSERT INTO transformers (name, power_kva, voltage_kv) VALUES ('ТП-R29', 500, 10) RETURNING transformer_id`);
    const b = await db.query(
        `INSERT INTO buildings (name, address, town, latitude, longitude, primary_transformer_id)
         VALUES ('R29-дом', 'ул. Тестовая', 'Ташкент', 41.31, 69.24, $1) RETURNING building_id`,
        [tr.rows[0].transformer_id]
    );
    const c = await db.query(
        `INSERT INTO controllers (serial_number, building_id, status) VALUES ('R29-c', $1, 'online') RETURNING controller_id`,
        [b.rows[0].building_id]
    );
    await db.query(
        `INSERT INTO metrics (controller_id, timestamp, amperage_ph1, amperage_ph2, amperage_ph3)
         VALUES ($1, NOW() - INTERVAL '1 minute', 100, 100, 100)`,
        [c.rows[0].controller_id]
    );
    await db.query('REFRESH MATERIALIZED VIEW mv_transformer_load_realtime');

    // Месяц bootstrap'а прошёл: секции на сегодняшнюю дату больше нет.
    await db.query('DROP TABLE analytics_history_current');
}, 60000);

afterAll(async () => {
    await dropAll();
    await db.close();
});

describe('[R-29] archive_daily_analytics() за дату без своей секции', () => {
    test('до миграции 052 — падает', async () => {
        await expect(db.query('SELECT archive_daily_analytics()')).rejects.toThrow(/no partition/);
    });

    test('после 052 — строка ложится в секцию DEFAULT; повторное применение — no-op', async () => {
        await db.query(M052);
        await db.query(M052);
        await db.query('SELECT archive_daily_analytics()');

        const r = await db.query(
            `SELECT tableoid::regclass::text AS part, analysis_date = CURRENT_DATE AS today
             FROM analytics_history WHERE analysis_type = 'daily_transformer_load'`
        );
        expect(r.rows).toEqual([{ part: 'analytics_history_default', today: true }]);
    });

    test('init/01 несёт ту же секцию DEFAULT (зеркало миграции)', () => {
        expect(INIT).toMatch(/CREATE TABLE IF NOT EXISTS analytics_history_default\s+PARTITION OF analytics_history DEFAULT;/);
    });
});
