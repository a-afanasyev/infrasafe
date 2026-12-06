/**
 * [N-22] stop() воркера дожидается идущего тика — в пределах бюджета.
 *
 * `stop()` снимал таймеры и сразу возвращался, а `gracefulShutdown` следом
 * закрывал Redis и пул. Тик, пойманный SIGTERM посреди работы, падал на
 * закрытом пуле: у outbox это `markSent` после успешной отправки в УК, и после
 * рестарта событие уходило повторно — от дубля спасала только идемпотентность
 * `event_id` на стороне УК.
 *
 * Ожидание ограничено: у контейнера 10 с между SIGTERM и SIGKILL, а у
 * gracefulShutdown — свой forceExit через 10 с.
 */
jest.mock('../../../src/config/database', () => ({ query: jest.fn(), getPool: jest.fn() }));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const logger = require('../../../src/utils/logger');
const { waitForIdle, STOP_WAIT_MS } = require('../../../src/utils/workerStop');

const WORKERS = [
    ['mvRefreshService', '../../../src/services/mvRefreshService'],
    ['ukOutboxService', '../../../src/services/uk/ukOutboxService'],
    ['alertVerificationService', '../../../src/services/alertVerificationService'],
    ['alertIntentReconciler', '../../../src/services/uk/alertIntentReconciler'],
    ['controllerStatusScheduler', '../../../src/services/controllerStatusScheduler'],
];

afterEach(() => jest.clearAllMocks());

describe.each(WORKERS)('[N-22] %s.stop()', (_name, mod) => {
    const worker = require(mod);

    afterEach(() => { worker._running = false; });

    test('ждёт окончания идущего тика', async () => {
        worker._running = true;
        let stopped = false;
        const stopping = worker.stop().then(() => { stopped = true; });

        await new Promise((r) => setTimeout(r, 120));
        expect(stopped).toBe(false);

        worker._running = false;
        await stopping;
        expect(stopped).toBe(true);
    });

    test('без идущего тика возвращается сразу', async () => {
        const t0 = Date.now();
        await worker.stop();
        expect(Date.now() - t0).toBeLessThan(100);
    });
});

// [N-58] Работа, запущенная слушателями событий, идёт мимо `_running`:
// переоткрытие (ALERT_REOPENED → _handleReopen, транзакция под advisory-локом) и
// проверки alertService (LEAK/VOLTAGE/HEATING_CHECK, VERIFY_*). SIGTERM посреди
// неё закрывал пул под открытой транзакцией.
describe('[N-58] stop() дожидается работы слушателей событий', () => {
    const alertEvents = require('../../../src/events/alertEvents');
    const db = require('../../../src/config/database');
    const verificationService = require('../../../src/services/alertVerificationService');
    const alertService = require('../../../src/services/alertService');

    function deferred() {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        return { promise, resolve, reject };
    }

    afterEach(() => jest.useRealTimers());

    test('ждёт идущего переоткрытия', async () => {
        const connect = deferred();
        db.getPool.mockReturnValue({ connect: () => connect.promise });
        alertEvents.emit(alertEvents.EVENTS.ALERT_REOPENED, { alertId: 7, reopenChainId: 'chain-n58' });

        let stopped = false;
        const stopping = verificationService.stop().then(() => { stopped = true; });
        await new Promise((r) => setTimeout(r, 120));
        expect(stopped).toBe(false);

        connect.reject(new Error('pool closed'));
        await stopping;
        expect(stopped).toBe(true);
    });

    test('ждёт проверки, запущенной событием телеметрии', async () => {
        const check = deferred();
        const spy = jest.spyOn(alertService, 'checkLeak').mockReturnValue(check.promise);
        alertEvents.emit(alertEvents.EVENTS.LEAK_CHECK, { controllerId: 3 });

        let stopped = false;
        const stopping = verificationService.stop().then(() => { stopped = true; });
        await new Promise((r) => setTimeout(r, 120));
        expect(stopped).toBe(false);

        check.resolve(null);
        await stopping;
        expect(stopped).toBe(true);
        spy.mockRestore();
    });

    // Слушатели, которые пишут outbox УК.
    test.each([
        ['ALERT_CREATED', { alertData: { type: 'LEAK_DETECTED' }, alertId: 11 }],
        ['ALERT_ENGINEER_REQUIRED', { alertData: { type: 'LEAK_DETECTED' }, alertId: 12, verificationId: 5 }],
    ])('ждёт пересылки в УК по %s', async (event, payload) => {
        require('../../../src/services/uk/alertForwarder');
        const configProxy = require('../../../src/services/uk/configProxy');
        const enabled = deferred();
        const spy = jest.spyOn(configProxy, 'isEnabled').mockReturnValue(enabled.promise);
        alertEvents.emit(alertEvents.EVENTS[event], payload);

        let stopped = false;
        const stopping = verificationService.stop().then(() => { stopped = true; });
        await new Promise((r) => setTimeout(r, 120));
        expect(stopped).toBe(false);

        enabled.resolve(false);
        await stopping;
        expect(stopped).toBe(true);
        spy.mockRestore();
    });

    test('зависшая работа не держит остановку дольше бюджета', async () => {
        jest.useFakeTimers();
        const hang = deferred();
        const spy = jest.spyOn(alertService, 'checkHeating').mockReturnValue(hang.promise);
        alertEvents.emit(alertEvents.EVENTS.HEATING_CHECK, { controllerId: 4 });

        let stopped = false;
        const stopping = verificationService.stop().then(() => { stopped = true; });
        await jest.advanceTimersByTimeAsync(STOP_WAIT_MS - 100);
        expect(stopped).toBe(false);
        await jest.advanceTimersByTimeAsync(200);
        await stopping;
        expect(stopped).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('alertVerificationService'));

        hang.resolve(null); // не оставлять висящую работу следующим тестам
        await jest.advanceTimersByTimeAsync(0);
        spy.mockRestore();
    });
});

describe('[N-22] waitForIdle', () => {
    test('не ждёт дольше бюджета и говорит об этом в логе', async () => {
        const stuck = { _running: true };
        const t0 = Date.now();

        const idle = await waitForIdle(stuck, 'stuck-worker', 150);

        expect(idle).toBe(false);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('stuck-worker'));
    });

    test('бюджет по умолчанию укладывается в 10 с до SIGKILL с запасом', () => {
        expect(STOP_WAIT_MS).toBeGreaterThan(0);
        expect(STOP_WAIT_MS).toBeLessThanOrEqual(5000);
    });
});
