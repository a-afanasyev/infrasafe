/**
 * [R-31] Столбцы DATE приходят из базы строкой 'YYYY-MM-DD'.
 *
 * node-pg по умолчанию разбирает DATE в Date на ЛОКАЛЬНОЙ полуночи процесса:
 * при поясе сервера Asia/Tashkent хранимое 2020-05-01 уходило в JSON как
 * '2020-04-30T19:00:00.000Z', редактор линии отрезал время — и дата сдвигалась
 * на день назад и на экране, и при сохранении. Разбор DATE задан в пуле
 * (src/config/database.js), поэтому правило одно для всех DATE-столбцов.
 *
 * Запуск: npm run test:db.
 */

// Пояс не UTC — иначе прежний разбор сдвига не показал бы. Node перечитывает
// TZ при присваивании.
process.env.TZ = 'Asia/Tashkent';

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');
const WaterLine = require('../../../src/models/WaterLine');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const INIT = fs.readFileSync(path.join(__dirname, '../../../database/init/01_init_database.sql'), 'utf8');

function extract(re, what) {
    const found = INIT.match(re);
    if (!found || !found.length) throw new Error(`не найдено в каноническом файле: ${what}`);
    return found.join('\n');
}

const DDL = [
    'CREATE EXTENSION IF NOT EXISTS postgis;',
    extract(/CREATE TABLE IF NOT EXISTS water_lines \([\s\S]*?\n\);/i, 'water_lines'),
    extract(/CREATE TABLE IF NOT EXISTS buildings \([\s\S]*?\n\);/i, 'buildings'),
    extract(/^ALTER TABLE buildings ADD COLUMN IF NOT EXISTS (?:cold|hot)_water_line_id .*$/gm, 'buildings.*_water_line_id'),
].join('\n');

beforeAll(async () => {
    await db.init();
    for (const t of ['buildings', 'water_lines']) await db.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    await db.query(DDL);
}, 60000);

afterAll(async () => {
    for (const t of ['buildings', 'water_lines']) await db.query(`DROP TABLE IF EXISTS ${t} CASCADE`);
    await db.close();
});

test('installation_date водной линии: записано 2020-05-01 — прочитано 2020-05-01', async () => {
    const created = await WaterLine.create({ name: 'R31-линия', installation_date: '2020-05-01' });
    expect(created.installation_date).toBe('2020-05-01');

    const read = await WaterLine.findById(created.line_id);
    expect(JSON.parse(JSON.stringify(read)).installation_date).toBe('2020-05-01');
});

test('любой DATE (не только installation_date) — строка без времени', async () => {
    const { rows } = await db.query(`SELECT DATE '2020-05-01' AS d, NULL::date AS n`);
    expect(rows[0]).toEqual({ d: '2020-05-01', n: null });
});
