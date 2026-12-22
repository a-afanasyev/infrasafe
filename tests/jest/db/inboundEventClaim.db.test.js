/**
 * [U-02/U-03] Входящее событие УК не теряется, если процесс упал между записью
 * `pending` и итоговым статусом. Захват живёт внутри SQL (возраст строки, гонка
 * двух UPDATE), поэтому проверка — на НАСТОЯЩЕМ Postgres.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const db = require('../../../src/config/database');
const { claimInboundEvent, EVENT_IN_PROGRESS } = require('../../../src/services/uk/inboundEvent');
const IntegrationLog = require('../../../src/models/IntegrationLog');
const webhookVerifier = require('../../../src/services/uk/webhookVerifier');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const UK_SQL = fs.readFileSync(path.join(__dirname, '../../../database/init/03_uk_integration.sql'), 'utf8');
const [TABLE_DDL] = /CREATE TABLE IF NOT EXISTS integration_log \([\s\S]*?\);/.exec(UK_SQL);

const eventOf = (event_id) => ({
    event_id, direction: 'from_uk', entity_type: 'building', entity_id: '7', action: 'building.created', payload: {}
});
const age = (id, minutes) => db.query(
    'UPDATE integration_log SET created_at = NOW() - make_interval(mins => $2::int) WHERE id = $1', [id, minutes]
);

beforeAll(async () => {
    await db.init();
    await db.query('DROP TABLE IF EXISTS integration_log');
    await db.query(TABLE_DDL);
}, 20000);

afterAll(async () => {
    await db.query('DROP TABLE IF EXISTS integration_log');
    await db.close();
});

// Незавершённая строка прошлого теста держала бы ту же сущность [U-18].
beforeEach(() => db.query('TRUNCATE integration_log'));

describe('[U-03] захват входящего события', () => {
    test('свежий pending — «ещё обрабатывается», а не «уже обработано»', async () => {
        const id = randomUUID();
        expect((await claimInboundEvent(eventOf(id))).status).toBe('pending');

        expect(await webhookVerifier.isDuplicateEvent(id)).toBe(false);
        await expect(claimInboundEvent(eventOf(id))).rejects.toMatchObject({ code: EVENT_IN_PROGRESS });
    });

    test.each(['pending', 'error'])('зависшая строка %s: из пяти одновременных повторов обрабатывает один', async (status) => {
        const id = randomUUID();
        const row = await claimInboundEvent(eventOf(id));
        await IntegrationLog.updateStatus(row.id, status);
        await age(row.id, 11);

        const results = await Promise.allSettled(Array.from({ length: 5 }, () => claimInboundEvent(eventOf(id))));

        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        for (const r of results.filter((x) => x.status === 'rejected')) expect(r.reason.code).toBe(EVENT_IN_PROGRESS);
    });

    test('обработанное событие — дубль и сколь угодно старым не захватывается', async () => {
        const id = randomUUID();
        const row = await claimInboundEvent(eventOf(id));
        await IntegrationLog.updateStatus(row.id, 'success');
        await age(row.id, 600);

        expect(await webhookVerifier.isDuplicateEvent(id)).toBe(true);
        expect(await claimInboundEvent(eventOf(id))).toBeNull();
    });
});
