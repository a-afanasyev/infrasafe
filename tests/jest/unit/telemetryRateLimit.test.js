/**
 * [Q-23] Лимиты телеметрии: по IP (до подписи) и по серийному номеру (после).
 *
 * Все контроллеры пойдут через один MQTT-мост, то есть с одного IP: лимит
 * только по IP стал бы общим бюджетом парка. Лимит по серийному номеру
 * отрезает одно зациклившееся устройство, не трогая остальных.
 */

jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));

const {
    applyTelemetryRateLimit,
    applyTelemetrySerialRateLimit,
    resetAllRateLimits,
    destroyAllLimiters
} = require('../../../src/middleware/rateLimiter');

const BRIDGE_IP = '10.8.0.2';
// req.telemetryController выставляет resolveTelemetryController: лимит по
// серийному номеру считается только для контроллера, который существует.
const run = ([middleware], controller, ip = BRIDGE_IP) => new Promise((resolve) => {
    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockImplementation(() => resolve(429)),
        set: jest.fn(),
    };
    const req = { ip, connection: { remoteAddress: ip }, body: {} };
    if (controller !== undefined) req.telemetryController = controller;
    middleware(req, res, () => resolve('next'));
});

async function burn(limiter, controller, n) {
    let last;
    for (let i = 0; i < n; i++) last = await run(limiter, controller);
    return last;
}

beforeEach(() => resetAllRateLimits());
afterAll(() => destroyAllLimiters());

describe('[Q-23] лимит по серийному номеру', () => {
    test('одно устройство упирается в свой бюджет, соседнее за тем же мостом — нет', async () => {
        let first;
        for (let i = 0; i < 200 && first === undefined; i++) {
            if (await run(applyTelemetrySerialRateLimit, { controller_id: 1 }) === 429) first = i;
        }
        expect(first).toBe(60);
        expect(await run(applyTelemetrySerialRateLimit, { controller_id: 2 })).toBe('next');
    });

    // Неизвестный (null) или невалидный (не искался — undefined) серийный номер
    // бюджета не заводит: иначе чужие запросы выжигали бы лимит настоящего
    // устройства и раздували хранилище лимитера.
    test.each([null, undefined])('контроллер %p — лимит не считается, запрос идёт к 404/422', async (controller) => {
        expect(await burn(applyTelemetrySerialRateLimit, controller, 100)).toBe('next');
    });
});

describe('[Q-23] лимит по IP — внешний рубеж с потолком под мост', () => {
    test('парк из 200 контроллеров за одним IP помещается в минутный бюджет', async () => {
        expect(await burn(applyTelemetryRateLimit, undefined, 200)).toBe('next');
    });
});

describe('[Q-23] переполнение хранилища лимитера в памяти', () => {
    test('предупреждение о переполнении — не чаще раза в интервал, а не на каждую вставку', () => {
        const logger = require('../../../src/utils/logger');
        const { SimpleRateLimiter } = require('../../../src/middleware/rateLimiter');
        const limiter = new SimpleRateLimiter({ max: 5, maxStoreEntries: 2, namespace: 'cap-test' });
        logger.warn.mockClear();
        for (let i = 0; i < 50; i++) {
            limiter._enforceStoreCap();
            limiter.store.set(`k${i}`, { hits: 1, resetTime: Date.now() + 60000 });
        }
        const capWarns = logger.warn.mock.calls.filter((c) => String(c[0]).includes('size cap'));
        expect(capWarns).toHaveLength(1);
        limiter.destroy();
    });
});
