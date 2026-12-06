/**
 * [QA #369] WaterSupplier пишет только существующие колонки `water_suppliers`.
 *
 * Модель вставляла и обновляла `company_name`, `service_area`, `notes` — в
 * таблице их нет ни в init, ни в миграциях. POST /api/water-suppliers поэтому
 * отвечал 500 всегда, а PUT с этими полями — тоже 500. Мок БД сверял только
 * текст запроса и этого не видел; здесь — настоящий Postgres и канонический DDL.
 *
 *   npm run test:db      — требует живой Postgres в DB_* переменных.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');
const WaterSupplier = require('../../../src/models/WaterSupplier');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(
        `[QA #369] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу. ` +
        'Задайте DB_NAME с "test" в имени (в CI это infrasafe_test).'
    );
}

const INIT_SQL = fs.readFileSync(path.join(__dirname, '../../../database/init/01_init_database.sql'), 'utf8');
const DDL = /CREATE TABLE IF NOT EXISTS water_suppliers \([\s\S]*?\n\);/.exec(INIT_SQL)[0];

const FULL = {
    name: 'Водоканал',
    supplier_type: 'cold_water',
    contact_person: 'Иванов',
    phone: '+998 71 222-22-22',
    email: 'vk@example.invalid',
    address: 'ул. Тестовая, 1',
    tariff_per_m3: 1500,
    contract_number: 'Д-1',
    contract_date: '2026-01-15',
    status: 'active',
};

describe('[QA #369] WaterSupplier — реальные колонки', () => {
    beforeAll(async () => {
        await db.init();
        await db.query('DROP TABLE IF EXISTS water_suppliers CASCADE');
        await db.query(DDL);
    });

    afterAll(async () => {
        await db.query('DROP TABLE IF EXISTS water_suppliers CASCADE');
        await db.close();
    });

    beforeEach(() => db.query('TRUNCATE water_suppliers RESTART IDENTITY'));

    test('create пишет все поля таблицы', async () => {
        const created = await WaterSupplier.create(FULL);
        const { rows } = await db.query(
            "SELECT name, supplier_type, contact_person, phone, email, address, tariff_per_m3::float AS tariff, contract_number, to_char(contract_date, 'YYYY-MM-DD') AS contract_date, status FROM water_suppliers WHERE supplier_id = $1",
            [created.supplier_id]
        );
        expect(rows[0]).toEqual({
            name: FULL.name, supplier_type: FULL.supplier_type, contact_person: FULL.contact_person,
            phone: FULL.phone, email: FULL.email, address: FULL.address, tariff: 1500,
            contract_number: FULL.contract_number, contract_date: FULL.contract_date, status: FULL.status,
        });
    });

    test('create с минимумом (name + supplier_type) проходит', async () => {
        const created = await WaterSupplier.create({ name: 'ГВС', supplier_type: 'hot_water' });
        expect(created.supplier_id).toBe(1);
    });

    test('update меняет переданные колонки, включая contract_date', async () => {
        const { supplier_id: id } = await WaterSupplier.create(FULL);
        await WaterSupplier.update(id, { phone: null, contract_date: '2026-02-01', tariff_per_m3: 1700 });
        const { rows } = await db.query(
            "SELECT phone, to_char(contract_date, 'YYYY-MM-DD') AS d, tariff_per_m3::float AS t FROM water_suppliers WHERE supplier_id = $1",
            [id]
        );
        expect(rows[0]).toEqual({ phone: null, d: '2026-02-01', t: 1700 });
    });

    test('несуществующие колонки в теле игнорируются, а не дают 500', async () => {
        const { supplier_id: id } = await WaterSupplier.create(FULL);
        await expect(WaterSupplier.update(id, { company_name: 'ACME', notes: 'x', service_area: 'A' }))
            .rejects.toMatchObject({ statusCode: 400 });
    });
});
