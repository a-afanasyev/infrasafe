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
const run = ([middleware], body, ip = BRIDGE_IP) => new Promise((resolve) => {
    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockImplementation(() => resolve(429)),
        set: jest.fn(),
    };
    middleware({ ip, connection: { remoteAddress: ip }, body }, res, () => resolve('next'));
});

async function burn(limiter, body, n) {
    let last;
    for (let i = 0; i < n; i++) last = await run(limiter, body);
    return last;
}

beforeEach(() => resetAllRateLimits());
afterAll(() => destroyAllLimiters());

describe('[Q-23] лимит по серийному номеру', () => {
    test('одно устройство упирается в свой бюджет, соседнее за тем же мостом — нет', async () => {
        let first;
        for (let i = 0; i < 200 && first === undefined; i++) {
            if (await run(applyTelemetrySerialRateLimit, { serial_number: 'CTRL-A' }) === 429) first = i;
        }
        expect(first).toBe(60);
        expect(await run(applyTelemetrySerialRateLimit, { serial_number: 'CTRL-B' })).toBe('next');
    });

    test('невалидный серийный номер ключом не становится — запрос идёт дальше, к 422', async () => {
        const bad = { serial_number: 'x'.repeat(500) };
        expect(await burn(applyTelemetrySerialRateLimit, bad, 100)).toBe('next');
        expect(await run(applyTelemetrySerialRateLimit, {})).toBe('next');
    });
});

describe('[Q-23] лимит по IP — внешний рубеж с потолком под мост', () => {
    test('парк из 200 контроллеров за одним IP помещается в минутный бюджет', async () => {
        expect(await burn(applyTelemetryRateLimit, {}, 200)).toBe('next');
    });
});
