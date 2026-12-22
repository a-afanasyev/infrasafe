/**
 * [U-18] УК повторяет событие до 30 минут, поэтому старое может прийти после
 * нового. Запоздавшее не должно перезаписывать более свежие данные, а статус,
 * пришедший раньше `request.created`, — пропадать. Порядок восстанавливается по
 * `timestamp` события из integration_log; всё это SQL, поэтому — живой Postgres.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const db = require('../../../src/config/database');
const alertEvents = require('../../../src/events/alertEvents');
const buildingSync = require('../../../src/services/uk/buildingSync');
const requestProcessor = require('../../../src/services/uk/requestProcessor');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const UK_SQL = fs.readFileSync(path.join(__dirname, '../../../database/init/03_uk_integration.sql'), 'utf8');
const ddl = (table) => new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([\\s\\S]*?\\n\\);`).exec(UK_SQL)[0];
const TABLES = ['integration_log', 'alert_request_map', 'uk_outbox', 'infrastructure_alerts', 'buildings'];
const drop = () => db.query(`DROP TABLE IF EXISTS ${TABLES.join(', ')} CASCADE`);

const NUMBER = '261222-001';
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

const building = (event, name, timestamp, id = 7) => buildingSync.handleBuildingWebhook({
    event_id: randomUUID(), event, timestamp, building: { id, name, address: name, town: 'Двор' }
});
const theBuilding = async () => (await db.query('SELECT name, uk_deleted_at FROM buildings')).rows[0];

let key;
const created = (timestamp) => requestProcessor.handleRequestWebhook({
    event_id: randomUUID(), event: 'request.created', timestamp, request: { request_number: NUMBER, source_event_id: key }
});
const status = (new_status, timestamp, event = 'request.status_changed') => requestProcessor.handleRequestWebhook({
    event_id: randomUUID(), event, timestamp, request: { request_number: NUMBER, new_status }
});
const mapping = async () => (await db.query('SELECT status, uk_request_number FROM alert_request_map')).rows[0];

let resolved;
const onResolved = ({ alertId }) => resolved.push(alertId);

beforeAll(async () => {
    await db.init();
    await drop();
    // Только столбцы, которых касаются запросы обработчиков.
    await db.query(`CREATE TABLE buildings (building_id SERIAL PRIMARY KEY, external_id UUID UNIQUE, name VARCHAR(100),
        address TEXT, town VARCHAR(100), latitude NUMERIC, longitude NUMERIC, uk_deleted_at TIMESTAMPTZ)`);
    await db.query('CREATE TABLE uk_outbox (event_id VARCHAR(64), status VARCHAR(20))');
    await db.query('CREATE TABLE infrastructure_alerts (alert_id INTEGER, status VARCHAR(30))');
    await db.query(ddl('integration_log'));
    await db.query(ddl('alert_request_map'));
    alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, onResolved);
}, 20000);

afterAll(async () => {
    alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, onResolved);
    await drop();
    await db.close();
});

beforeEach(async () => {
    resolved = [];
    key = randomUUID();
    await db.query(`TRUNCATE ${TABLES.join(', ')}`);
    await db.query('INSERT INTO alert_request_map (infrasafe_alert_id, idempotency_key, status) VALUES (42, $1, $2)', [key, 'sent']);
});

describe('[U-18] здания', () => {
    test('запоздавшее building.updated не перезаписывает новое', async () => {
        await building('building.created', 'Первое', at(60));
        await building('building.updated', 'Новое', at(5));
        await building('building.updated', 'Старое', at(30));

        expect((await theBuilding()).name).toBe('Новое');
        const { rows } = await db.query("SELECT 1 FROM integration_log WHERE status = 'success'");
        expect(rows).toHaveLength(3); // для УК событие принято, повторять нечего
    });

    test('запоздавшее обновление не воскрешает удалённое здание, создание — не создаёт', async () => {
        await building('building.created', 'Дом', at(60));
        await building('building.deleted', 'Дом', at(5));
        await building('building.updated', 'Дом', at(30));
        expect((await theBuilding()).uk_deleted_at).not.toBeNull();

        await building('building.deleted', 'Другой', at(5), 8);
        await building('building.created', 'Другой', at(30), 8);
        expect((await db.query('SELECT 1 FROM buildings')).rowCount).toBe(1);
    });

    test('порядок соблюдён, время равно или его нет — применяется', async () => {
        const same = at(10);
        await building('building.created', 'А', same);
        await building('building.updated', 'Б', same);
        expect((await theBuilding()).name).toBe('Б');
        await building('building.updated', 'В', undefined);
        expect((await theBuilding()).name).toBe('В');
        await building('building.updated', 'Г', at(1));
        expect((await theBuilding()).name).toBe('Г');
    });

    test('время из далёкого будущего не запирает здание для следующих событий', async () => {
        await building('building.created', 'А', at(-24 * 60));
        await building('building.updated', 'Б', at(0));
        expect((await theBuilding()).name).toBe('Б');
    });
});

describe('[U-18] заявки', () => {
    test('запоздавший промежуточный статус не открывает закрытую заявку', async () => {
        await created(at(60));
        await status('Принято', at(5));
        await status('В работе', at(30));

        expect(await mapping()).toMatchObject({ status: 'resolved' });
        expect(resolved).toEqual([42]);
    });

    test('запоздавшее «Принято» не закрывает возвращённую в работу заявку', async () => {
        await created(at(60));
        await status('Возвращена', at(5));
        await status('Принято', at(30));

        expect(await mapping()).toMatchObject({ status: 'active' });
        expect(resolved).toEqual([]);
    });

    test('«Принято» раньше request.created: заявка закрывается, алерт не зависает', async () => {
        await status('Принято', at(5));
        await created(at(30));

        expect(await mapping()).toEqual({ status: 'resolved', uk_request_number: NUMBER });
        expect(resolved).toEqual([42]);
    });

    test('из нескольких ранних статусов берётся последний по времени события', async () => {
        await status('Возвращена', at(5));
        await status('Принято', at(20));
        await created(at(30));

        expect(await mapping()).toMatchObject({ status: 'active' });
        expect(resolved).toEqual([]);
    });

    test('повторное request.created не открывает закрытую заявку', async () => {
        await created(at(60));
        await status('Принято', at(5));
        await created(at(30));

        expect(await mapping()).toMatchObject({ status: 'resolved' });
        expect(resolved).toEqual([42]);
    });
});
