/**
 * [S-INJ-4 / N-36] Типы в теле и схемы на PUT.
 *
 * Было: `isXSSFree` пропускал не-строки, поэтому `name: ["<script>…"]`
 * проходил проверку и сохранялся как `{"<script>…"}`, а объект — как
 * `"[object Object]"`; `isFloat`/`isInt`/`isIn` проверяют каждый элемент
 * массива, и `latitude: [41.3]` доезжал до БД (500). На PUT пяти сущностей
 * схемы не было вовсе, а `PUT /buildings/:id` проверялся схемой СОЗДАНИЯ — то
 * есть частичное обновление (координаты из редактора карты) отвергалось.
 *
 * Тесты бьют по собранным маршрутам: предмет проверки — что схема стоит на
 * пути и что она частичная.
 */

jest.mock('../../../src/middleware/auth', () => ({
    isAdmin: (req, res, next) => next(),
    authenticateJWT: (req, res, next) => next(),
}));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

// Любой обработчик — заглушка 200: если валидация пропустит тело, тест увидит 200.
const stubController = () => new Proxy({}, {
    get: (_t, name) => (typeof name === 'string' ? (req, res) => res.json({ success: true }) : undefined),
});
jest.mock('../../../src/controllers/transformerController', () => stubController());
jest.mock('../../../src/controllers/waterLineController', () => stubController());
jest.mock('../../../src/controllers/lineController', () => stubController());
jest.mock('../../../src/controllers/waterSupplierController', () => stubController());
jest.mock('../../../src/controllers/coldWaterSourceController', () => stubController());
jest.mock('../../../src/controllers/heatSourceController', () => stubController());
jest.mock('../../../src/controllers/buildingController', () => stubController());
jest.mock('../../../src/controllers/controllerController', () => stubController());
jest.mock('../../../src/controllers/admin', () => stubController());

const request = require('supertest');
const express = require('express');

const buildApp = (mountPath, routesPath) => {
    const app = express();
    app.use(express.json());
    app.use(mountPath, require(routesPath));
    app.use(require('../../../src/middleware/errorHandler'));
    return app;
};

const fields = (res) => (res.body.error?.details || []).map(d => d.field);

// [маршрут, файл роутов, частичное тело, которое должно пройти]
const ENTITY_PUTS = [
    ['/api/transformers', '../../../src/routes/transformerRoutes', { name: 'ТП-2' }],
    ['/api/water-lines', '../../../src/routes/waterLineRoutes', { name: 'ВЛ-2' }],
    ['/api/water-suppliers', '../../../src/routes/waterSupplierRoutes', { phone: '+998 71 000-00-00' }],
    ['/api/cold-water-sources', '../../../src/routes/waterSourceRoutes', { notes: 'осмотр' }],
    ['/api/heat-sources', '../../../src/routes/heatSourceRoutes', { notes: 'осмотр' }],
    ['/api/buildings', '../../../src/routes/buildingRoutes', { latitude: 41.31, longitude: 69.24 }],
];

describe.each(ENTITY_PUTS)('[S-INJ-4] PUT %s/:id', (base, routes, partial) => {
    const put = (body) => request(buildApp(base, routes)).put(`${base}/1`).send(body);

    test('частичное обновление проходит', async () => {
        const res = await put(partial);
        expect(res.status).toBe(200);
    });

    test.each([
        [['<script>alert(1)</script>']],
        [{ a: 1 }],
        [['ok']],
    ])('name = %j → 400 по полю name', async (value) => {
        const res = await put({ name: value });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('name');
    });

    test('пустое имя → 400: колонка NOT NULL', async () => {
        const res = await put({ name: '   ' });
        expect(res.status).toBe(400);
    });

    test('XSS в имени → 400', async () => {
        const res = await put({ name: '<script>alert(1)</script>' });
        expect(res.status).toBe(400);
    });
});

describe('[S-INJ-4] числа и перечисления не принимают списки', () => {
    const app = () => buildApp('/api/transformers', '../../../src/routes/transformerRoutes');

    test.each([
        ['latitude', [41.3]],
        ['power_kva', [100]],
        ['status', ['active']],
        ['installation_date', ['2020-01-01']],
    ])('PUT %s = %j → 400', async (field, value) => {
        const res = await request(app()).put('/api/transformers/1').send({ [field]: value });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain(field);
    });

    test('POST: name-список отвергается и в схеме создания', async () => {
        const res = await request(app()).post('/api/transformers')
            .send({ name: ['<script>x</script>'], power_kva: 100, voltage_kv: 10 });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('name');
    });

    test('POST /api/water-lines: число в текстовом поле → 400', async () => {
        const res = await request(buildApp('/api/water-lines', '../../../src/routes/waterLineRoutes'))
            .post('/api/water-lines').send({ name: 'ВЛ', material: { a: 1 } });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('material');
    });
});

describe('[S-INJ-4] NOT NULL-колонки нельзя обнулить через PUT', () => {
    test.each([
        ['/api/transformers', '../../../src/routes/transformerRoutes', 'power_kva'],
        ['/api/cold-water-sources', '../../../src/routes/waterSourceRoutes', 'latitude'],
        ['/api/heat-sources', '../../../src/routes/heatSourceRoutes', 'address'],
        ['/api/buildings', '../../../src/routes/buildingRoutes', 'town'],
    ])('%s: %s = null → 400', async (base, routes, field) => {
        const res = await request(buildApp(base, routes)).put(`${base}/1`).send({ [field]: null });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain(field);
    });
});

describe('[N-36] PUT /api/buildings/:id — частичная схема', () => {
    const put = (body) => request(buildApp('/api/buildings', '../../../src/routes/buildingRoutes'))
        .put('/api/buildings/1').send(body);

    test('только поля-связи (A-06) проходят без name/address/town', async () => {
        const res = await put({ primary_transformer_id: null, cold_water_line_id: 3 });
        expect(res.status).toBe(200);
    });

    test('широта строкой-не-числом → 400', async () => {
        const res = await put({ latitude: 'abc' });
        expect(res.status).toBe(400);
    });
});

describe('[S-INJ-4] PUT /api/controllers/:id — полная замена, строки строго строками', () => {
    const put = (body) => request(buildApp('/api/controllers', '../../../src/routes/controllerRoutes'))
        .put('/api/controllers/1').send(body);
    const valid = { serial_number: 'SN-1', vendor: null, model: '', building_id: 1, status: 'online' };

    test('тело формы админки проходит (vendor = null допустим)', async () => {
        const res = await put(valid);
        expect(res.status).toBe(200);
    });

    test.each(['serial_number', 'vendor', 'model'])('%s-список → 400', async (field) => {
        const res = await put({ ...valid, [field]: ['<script>x</script>'] });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain(field);
    });

    test('building_id-список → 400', async () => {
        const res = await put({ ...valid, building_id: [1] });
        expect(res.status).toBe(400);
    });
});

describe('[S-INJ-4] двойники в /api/admin/* под той же схемой', () => {
    const app = () => buildApp('/api/admin', '../../../src/routes/adminRoutes');

    test.each([
        ['/api/admin/buildings/1'],
        ['/api/admin/transformers/1'],
        ['/api/admin/water-lines/1'],
        ['/api/admin/cold-water-sources/CWS-1'],
        ['/api/admin/heat-sources/HS-1'],
    ])('PUT %s: name-список → 400', async (url) => {
        const res = await request(app()).put(url).send({ name: ['<script>x</script>'] });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('name');
    });

    // ревью #369 (L-2): POST-двойники админки шли без схемы вовсе.
    test('POST /api/admin/buildings: name-список → 400', async () => {
        const res = await request(app()).post('/api/admin/buildings')
            .send({ name: ['x'], address: 'ул. 1', town: 'Ташкент', latitude: 41.3, longitude: 69.2 });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('name');
    });

    test('POST /api/admin/controllers: serial_number-список → 400', async () => {
        const res = await request(app()).post('/api/admin/controllers')
            .send({ serial_number: ['x'], building_id: 1, status: 'online' });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('serial_number');
    });

    test('PUT /api/admin/controllers/1: serial_number-список → 400', async () => {
        const res = await request(app()).put('/api/admin/controllers/1')
            .send({ serial_number: ['x'], building_id: 1, status: 'online' });
        expect(res.status).toBe(400);
    });
});

describe('[QA #369] поставщики воды: поля таблицы и русские подписи', () => {
    const put = (body) => request(buildApp('/api/water-suppliers', '../../../src/routes/waterSupplierRoutes'))
        .put('/api/water-suppliers/1').send(body);

    test('сообщение об ошибке — с русской подписью поля, а не именем колонки', async () => {
        const res = await put({ phone: ['1'] });
        expect(res.status).toBe(400);
        const msg = res.body.error.details.find(d => d.field === 'phone').message;
        expect(msg).toContain('«Телефон»');
    });

    test('contract_date проверяется как дата', async () => {
        const res = await put({ contract_date: 'вчера' });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('contract_date');
    });
});

// Управляющие символы собираются из кодов: так их не съест ни редактор, ни diff.
const ch = (code) => String.fromCharCode(code);

describe('[QA #369] управляющие символы в текстовых полях', () => {
    const tPut = (body) => request(buildApp('/api/transformers', '../../../src/routes/transformerRoutes'))
        .put('/api/transformers/1').send(body);
    const sPut = (body) => request(buildApp('/api/cold-water-sources', '../../../src/routes/waterSourceRoutes'))
        .put('/api/cold-water-sources/CWS-1').send(body);

    test.each([
        ['ESC', 0x1b], ['LF', 0x0a], ['CR', 0x0d], ['TAB', 0x09], ['NUL', 0x00], ['DEL', 0x7f],
        ['C1 CSI', 0x9b], ['U+2028', 0x2028], ['U+2029', 0x2029],
    ])('однострочное поле (name, location): %s → 400', async (_label, code) => {
        for (const field of ['name', 'location']) {
            const res = await tPut({ [field]: `ТП${ch(code)}1` });
            expect([field, res.status]).toEqual([field, 400]);
            expect(fields(res)).toContain(field);
        }
    });

    test('многострочное поле (notes): переводы строк и табуляция допустимы', async () => {
        const res = await sPut({ notes: `строка 1${ch(0x0d)}${ch(0x0a)}строка 2${ch(0x0a)}${ch(0x09)}отступ` });
        expect(res.status).toBe(200);
    });

    test.each([['ESC', 0x1b], ['NUL', 0x00], ['C1 CSI', 0x9b], ['U+2028', 0x2028]])(
        'многострочное поле (notes): %s → 400', async (_label, code) => {
            const res = await sPut({ notes: `a${ch(code)}b` });
            expect(res.status).toBe(400);
            expect(fields(res)).toContain('notes');
        });

    test('кириллица, кавычки-ёлочки, тире и № проходят', async () => {
        expect((await tPut({ name: 'ТП «Восток-1» — №2' })).status).toBe(200);
    });
});

describe('[QA #369] геометрия линий: main_path и branches', () => {
    const P = { lat: 41.31, lng: 69.24 };
    const routes = [
        ['/api/lines', '../../../src/routes/lineRoutes'],
        ['/api/water-lines', '../../../src/routes/waterLineRoutes'],
    ];

    test.each(routes)('%s: мусор в геометрии → 400', async (base, file) => {
        const bad = [
            { main_path: 'not-an-array' },
            { main_path: [{ lat: 'x', lng: {} }] },
            { main_path: [{ lat: 91, lng: 69 }] },
            { main_path: [{ lat: 41, lng: 181 }] },
            { main_path: [[41.3, 69.2]] },
            { main_path: [P, null] },
            { main_path: Array.from({ length: 1001 }, () => P) },
            { branches: [[{ lat: 'x', lng: 1 }]] },
            { branches: [P] },
            { branches: 'x' },
        ];
        for (const body of bad) {
            const res = await request(buildApp(base, file)).put(`${base}/1`).send(body);
            expect([JSON.stringify(body).slice(0, 60), res.status]).toEqual([JSON.stringify(body).slice(0, 60), 400]);
        }
    });

    test.each(routes)('%s: корректная геометрия и null проходят', async (base, file) => {
        for (const body of [
            { main_path: [P, { lat: '41.32', lng: 69.25, order: 1 }] },
            { main_path: [], branches: [] },
            { branches: [[P, P]] },
            { main_path: null, branches: null },
        ]) {
            const res = await request(buildApp(base, file)).put(`${base}/1`).send(body);
            expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 200]);
        }
    });
});

describe('[QA #369] поля-связи здания — целое > 0 или null', () => {
    const LINKS = ['primary_transformer_id', 'backup_transformer_id', 'primary_line_id', 'backup_line_id',
        'cold_water_line_id', 'hot_water_line_id', 'cold_water_supplier_id', 'hot_water_supplier_id'];
    const put = (body) => request(buildApp('/api/buildings', '../../../src/routes/buildingRoutes'))
        .put('/api/buildings/1').send(body);

    test.each(LINKS)('%s: список, строка, ноль и вне int4 → 400', async (field) => {
        for (const value of [[2], 'abc', 0, 2147483648]) {
            const res = await put({ [field]: value });
            expect([field, value, res.status]).toEqual([field, value, 400]);
            expect(fields(res)).toContain(field);
        }
    });

    test.each(LINKS)('%s: null (сброс) и целое проходят', async (field) => {
        expect((await put({ [field]: null })).status).toBe(200);
        expect((await put({ [field]: 3 })).status).toBe(200);
    });

    test('POST проверяет поля-связи так же', async () => {
        const res = await request(buildApp('/api/buildings', '../../../src/routes/buildingRoutes')).post('/api/buildings')
            .send({ name: 'Дом', address: 'ул. 1', town: 'Ташкент', latitude: 41.3, longitude: 69.2, hot_water_line_id: [1] });
        expect(res.status).toBe(400);
        expect(fields(res)).toContain('hot_water_line_id');
    });
});
