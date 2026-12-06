/**
 * [Q-09] AlertRequestMap.areAllTerminal на живом Postgres.
 *
 * Многодомный алерт закрывается, когда закрыты ВСЕ его заявки. Привязка, чьё
 * событие в outbox умерло (`uk_outbox.status = 'dead'`), остаётся `pending`
 * навсегда: заявки по ней не будет. Раньше она считалась незакрытой, и один
 * недоставленный дом держал алерт активным вечно, а dedup не давал создать
 * новый. Такие привязки теперь не учитываются — но если мёртвые ВСЕ, алерт
 * сам не закрывается: закрывать его по одним отказам доставки нельзя.
 *
 * Связь outbox ↔ привязка: `uk_outbox.event_id = alert_request_map.idempotency_key`
 * (VARCHAR против UUID — запрос приводит тип, это и проверяется здесь).
 *
 *   npm run test:db      — требует живой Postgres в DB_* переменных.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');
const AlertRequestMap = require('../../../src/models/AlertRequestMap');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(
        `[Q-09] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу. ` +
        'Задайте DB_NAME с "test" в имени (в CI это infrasafe_test).'
    );
}

const read = (rel) => fs.readFileSync(path.join(__dirname, '../../../', rel), 'utf8');

function extractCreateTable(sql, table) {
    const re = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`, 'i');
    const found = re.exec(sql);
    if (!found) throw new Error(`[Q-09] DDL не найден в каноническом файле: ${table}`);
    return found[0];
}

const DDL = [
    extractCreateTable(read('database/init/03_uk_integration.sql'), 'alert_request_map'),
    extractCreateTable(read('database/migrations/022_uk_outbox.sql'), 'uk_outbox'),
].join('\n');

const TABLES = 'uk_outbox, alert_request_map';
const ALERT_ID = 42;
let seq = 0;

/**
 * Привязка алерта к дому; `outbox` — статус строки outbox по её ключу
 * (null — строки нет, как у привязок до outbox).
 */
async function mapping(status, outbox = null) {
    seq += 1;
    const key = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    const building = `11111111-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    await db.query(
        `INSERT INTO alert_request_map (infrasafe_alert_id, building_external_id, idempotency_key, status)
         VALUES ($1, $2, $3, $4)`,
        [ALERT_ID, building, key, status]
    );
    if (outbox) {
        await db.query(
            "INSERT INTO uk_outbox (event_id, payload_body, status) VALUES ($1, '{}', $2)",
            [key, outbox]
        );
    }
}

describe('[Q-09] areAllTerminal не ждёт привязок с мёртвым событием', () => {
    beforeAll(async () => {
        await db.init();
        await db.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE`);
        await db.query(DDL);
    });

    afterAll(async () => {
        await db.query(`DROP TABLE IF EXISTS ${TABLES} CASCADE`);
        await db.close();
    });

    beforeEach(() => db.query(`TRUNCATE ${TABLES} RESTART IDENTITY`));

    test('2 закрыты + 1 pending с мёртвым событием → терминально', async () => {
        await mapping('resolved', 'sent');
        await mapping('resolved', 'sent');
        await mapping('pending', 'dead');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(true);
    });

    test('единственная привязка мертва → НЕ терминально (сам по отказам не закрываем)', async () => {
        await mapping('pending', 'dead');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(false);
    });

    test('все привязки мертвы → НЕ терминально', async () => {
        await mapping('pending', 'dead');
        await mapping('pending', 'dead');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(false);
    });

    test('2 закрыты + 1 pending с живым событием → НЕ терминально', async () => {
        await mapping('resolved', 'sent');
        await mapping('resolved', 'sent');
        await mapping('pending', 'pending');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(false);
    });

    test('2 закрыты + 1 active, событие отправлено → НЕ терминально', async () => {
        await mapping('resolved', 'sent');
        await mapping('resolved', 'sent');
        await mapping('active', 'sent');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(false);
    });

    // Ревью #369: УК закрыла заявку вебхуком, хотя наш ack потерялся и строка
    // outbox умерла. Закрытая привязка остаётся закрытой и считается.
    test('единственная привязка resolved при мёртвом событии → терминально', async () => {
        await mapping('resolved', 'dead');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(true);
    });

    test('resolved+dead и pending+dead → терминально (живых незакрытых нет)', async () => {
        await mapping('resolved', 'dead');
        await mapping('pending', 'dead');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(true);
    });

    test('привязки без строки outbox считаются как раньше', async () => {
        await mapping('resolved');
        await mapping('cancelled');
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(true);
    });

    test('без привязок → НЕ терминально', async () => {
        expect(await AlertRequestMap.areAllTerminal(ALERT_ID)).toBe(false);
    });
});
