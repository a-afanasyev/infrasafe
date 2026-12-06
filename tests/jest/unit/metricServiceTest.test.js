jest.mock('../../../src/config/database', () => ({
    query: jest.fn()
}));

jest.mock('../../../src/models/Metric', () => ({
    findAll: jest.fn(),
    findById: jest.fn(),
    findByControllerId: jest.fn(),
    aggregateByControllerId: jest.fn(),
    findLastForAllControllers: jest.fn(),
    create: jest.fn(),
    delete: jest.fn(),
    deleteOlderThan: jest.fn()
}));

jest.mock('../../../src/models/Controller', () => ({
    findById: jest.fn(),
    findBySerialNumber: jest.fn(),
    recordTelemetry: jest.fn()
}));

jest.mock('../../../src/services/cacheService', () => ({
    get: jest.fn(),
    set: jest.fn(),
    invalidate: jest.fn(),
    invalidatePattern: jest.fn()
}));

jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
}));

const Metric = require('../../../src/models/Metric');
const Controller = require('../../../src/models/Controller');
const cacheService = require('../../../src/services/cacheService');
const logger = require('../../../src/utils/logger');

// Строка, как её возвращает INSERT … RETURNING *: метка устройства и время
// приёма. skewSec — на сколько сэмпл пришёл позже своей метки.
const storedRow = (fields, skewSec = 0) => {
    const received = Date.now();
    return {
        metric_id: 2,
        controller_id: 1,
        ...fields,
        timestamp: new Date(received - skewSec * 1000).toISOString(),
        received_at: new Date(received).toISOString(),
    };
};

// metricService is a singleton
let metricService;
// [B-005-LEAK test] metricService is re-required inside isolateModules each
// beforeEach, which gives it a FRESH alertEvents instance. To spy on the emit
// the service actually uses, capture alertEvents from the SAME isolate graph.
let isolatedAlertEvents;

beforeEach(() => {
    jest.clearAllMocks();
    cacheService.get.mockResolvedValue(null);
    cacheService.set.mockResolvedValue(undefined);
    cacheService.invalidate.mockResolvedValue(undefined);
    cacheService.invalidatePattern.mockResolvedValue(undefined);
    Controller.recordTelemetry.mockResolvedValue({
        prev_status: 'online', status: 'online', prev_clock_skew_seconds: 0, clock_skew_seconds: 0
    });

    jest.isolateModules(() => {
        metricService = require('../../../src/services/metricService');
        isolatedAlertEvents = require('../../../src/events/alertEvents');
    });
});

describe('MetricService', () => {
    const mockMetric = {
        metric_id: 1,
        controller_id: 1,
        timestamp: '2026-01-01T00:00:00Z',
        voltage: 220,
        amperage: 10
    };

    const mockPaginated = {
        data: [mockMetric],
        pagination: { page: 1, limit: 10, total: 1, totalPages: 1 }
    };

    const mockController = {
        controller_id: 1,
        serial_number: 'SN-001',
        status: 'online'
    };

    describe('getAllMetrics', () => {
        test('returns data from cache when available', async () => {
            cacheService.get.mockResolvedValue(mockPaginated);

            const result = await metricService.getAllMetrics();

            expect(result).toEqual(mockPaginated);
            expect(Metric.findAll).not.toHaveBeenCalled();
        });

        test('fetches from DB and caches on miss', async () => {
            Metric.findAll.mockResolvedValue(mockPaginated);

            const result = await metricService.getAllMetrics(1, 10, 'timestamp', 'desc');

            expect(Metric.findAll).toHaveBeenCalledWith(1, 10, 'timestamp', 'desc');
            expect(cacheService.set).toHaveBeenCalled();
            expect(result).toEqual(mockPaginated);
        });

        test('uses default parameters', async () => {
            Metric.findAll.mockResolvedValue(mockPaginated);

            await metricService.getAllMetrics();

            expect(Metric.findAll).toHaveBeenCalledWith(1, 10, 'timestamp', 'desc');
        });

        test('throws on DB error', async () => {
            Metric.findAll.mockRejectedValue(new Error('DB error'));

            await expect(metricService.getAllMetrics()).rejects.toThrow('DB error');
        });
    });

    describe('getMetricById', () => {
        test('returns data from cache when available', async () => {
            cacheService.get.mockResolvedValue(mockMetric);

            const result = await metricService.getMetricById(1);

            expect(result).toEqual(mockMetric);
            expect(Metric.findById).not.toHaveBeenCalled();
        });

        test('fetches from DB and caches on miss', async () => {
            Metric.findById.mockResolvedValue(mockMetric);

            const result = await metricService.getMetricById(1);

            expect(Metric.findById).toHaveBeenCalledWith(1);
            expect(cacheService.set).toHaveBeenCalled();
            expect(result).toEqual(mockMetric);
        });

        test('returns null when not found', async () => {
            Metric.findById.mockResolvedValue(null);

            const result = await metricService.getMetricById(999);

            expect(result).toBeNull();
        });

        test('does not cache null result', async () => {
            Metric.findById.mockResolvedValue(null);

            await metricService.getMetricById(999);

            expect(cacheService.set).not.toHaveBeenCalled();
        });

        test('throws on DB error', async () => {
            Metric.findById.mockRejectedValue(new Error('DB error'));

            await expect(metricService.getMetricById(1)).rejects.toThrow('DB error');
        });
    });

    describe('createMetric', () => {
        test('creates metric with valid data', async () => {
            const metricData = { controller_id: 1, electricity_ph1: 220, amperage_ph1: 10 };
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow(metricData));

            const result = await metricService.createMetric(metricData);

            expect(Metric.create).toHaveBeenCalledWith(expect.objectContaining(metricData));
            expect(result).toHaveProperty('metric_id', 2);
        });

        // [Q-06] Статус не ставится безусловно: один условный UPDATE в модели
        // (offline → online, maintenance не трогается — проверено на живой
        // схеме в tests/jest/db/telemetryIngest.db.test.js).
        test('marks the controller via recordTelemetry with the sample clock skew', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ humidity: 40 }, 30));

            await metricService.createMetric({ controller_id: 1, humidity: 40 });

            expect(Controller.recordTelemetry).toHaveBeenCalledWith(1, 30, expect.any(Number));
        });

        test('throws CONTROLLER_NOT_FOUND when controller does not exist', async () => {
            Controller.findById.mockResolvedValue(null);

            await expect(metricService.createMetric({ controller_id: 999, humidity: 40 })).rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
        });

        test('throws when controller_id is missing', async () => {
            await expect(metricService.createMetric({})).rejects.toThrow();
        });

        // [Q-10] Сброс кэшей на каждый сэмпл убран: три SCAN Redis на горячем
        // пути, а кэш списка всё равно не попадал. Выдача живёт по TTL.
        test('does not invalidate metric caches per sample', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ humidity: 40 }));

            await metricService.createMetric({ controller_id: 1, humidity: 40 });

            expect(cacheService.invalidatePattern).not.toHaveBeenCalled();
            expect(cacheService.invalidate).not.toHaveBeenCalled();
        });

        // [TEL-1] leak_sensor — только JSON boolean. Прежняя подстановка
        // 1/"1"/"true" → true (B-005-LEAK) снята вместе с нестрогим типом:
        // нераспознанная строка молча превращалась в «нет показания».
        describe('LEAK_CHECK emit — strict boolean leak_sensor', () => {
            beforeEach(() => {
                Controller.findById.mockResolvedValue(mockController);
            });

            test('emits LEAK_CHECK for leak_sensor=true', async () => {
                Metric.create.mockResolvedValue(storedRow({ leak_sensor: true }));
                const spy = jest.spyOn(isolatedAlertEvents, 'emit');
                await metricService.createMetric({ controller_id: 1, leak_sensor: true });
                const leakEmits = spy.mock.calls.filter(c => c[0] === isolatedAlertEvents.EVENTS.LEAK_CHECK);
                expect(leakEmits).toHaveLength(1);
                expect(leakEmits[0][1]).toMatchObject({ controllerId: 1 });
                spy.mockRestore();
            });

            it.each([false, null, undefined])('does NOT emit LEAK_CHECK when leak_sensor=%p', async (val) => {
                Metric.create.mockResolvedValue(storedRow({ leak_sensor: val }));
                const spy = jest.spyOn(isolatedAlertEvents, 'emit');
                await metricService.createMetric({ controller_id: 1, leak_sensor: val });
                expect(spy.mock.calls.filter(c => c[0] === isolatedAlertEvents.EVENTS.LEAK_CHECK)).toHaveLength(0);
                spy.mockRestore();
            });

            it.each([1, '1', 'true', 't', 0, ''])('rejects non-boolean leak_sensor=%p with VALIDATION_ERROR', async (val) => {
                await expect(metricService.createMetric({ controller_id: 1, leak_sensor: val }))
                    .rejects.toMatchObject({
                        code: 'VALIDATION_ERROR',
                        details: [expect.objectContaining({ field: 'leak_sensor', code: 'wrong_type' })]
                    });
                expect(Metric.create).not.toHaveBeenCalled();
            });
        });

        // [Q-07] Проверки запускает сэмпл, чья метка внутри окна шлюзов (600 с):
        // запоздавшая на минуты авария — всё ещё авария. Старше окна (досылка,
        // часы ушли назад) — проверять нечего.
        describe('alert checks for samples inside the gate window', () => {
            const sample = { controller_id: 1, leak_sensor: true, electricity_ph1: 170, hot_water_in_temp: 20 };
            const emitted = (spy) => spy.mock.calls.map(c => c[0]);
            const ALL = () => [
                isolatedAlertEvents.EVENTS.LEAK_CHECK,
                isolatedAlertEvents.EVENTS.VOLTAGE_CHECK,
                isolatedAlertEvents.EVENTS.HEATING_CHECK,
            ];

            beforeEach(() => Controller.findById.mockResolvedValue(mockController));

            it.each([[5, 'live'], [180, '3 min late'], [600, 'window edge'], [-290, 'future-dated']])(
                'skew %p s (%s) → LEAK/VOLTAGE/HEATING checks', async (skew) => {
                    Metric.create.mockResolvedValue(storedRow(sample, skew));
                    const spy = jest.spyOn(isolatedAlertEvents, 'emit');
                    await metricService.createMetric(sample);
                    expect(emitted(spy)).toEqual(expect.arrayContaining(ALL()));
                    spy.mockRestore();
                });

            it.each([[601, 'just outside'], [1200, 'slow clock'], [2 * 3600, 'backfill']])(
                'skew %p s (%s) → stored, no checks', async (skew) => {
                    Metric.create.mockResolvedValue(storedRow(sample, skew));
                    const spy = jest.spyOn(isolatedAlertEvents, 'emit');
                    await metricService.createMetric(sample);
                    expect(Metric.create).toHaveBeenCalled();
                    expect(emitted(spy)).toHaveLength(0);
                    spy.mockRestore();
                });
        });

        test('clamps the clock skew to the INTEGER column range', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue({
                metric_id: 2, controller_id: 1,
                timestamp: '1900-01-01T00:00:00Z', received_at: new Date().toISOString()
            });

            await metricService.createMetric({ controller_id: 1, humidity: 40 });

            expect(Controller.recordTelemetry).toHaveBeenCalledWith(1, 2147483647, expect.any(Number));
        });

        test('logs once when the controller clock crosses the tolerance, not per sample', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ humidity: 40 }, 1200));
            Controller.recordTelemetry
                .mockResolvedValueOnce({ prev_status: 'online', status: 'online', prev_clock_skew_seconds: 0, clock_skew_seconds: 1200 })
                .mockResolvedValueOnce({ prev_status: 'online', status: 'online', prev_clock_skew_seconds: 1200, clock_skew_seconds: 1200 });

            await metricService.createMetric({ controller_id: 1, humidity: 40 });
            await metricService.createMetric({ controller_id: 1, humidity: 40 });

            const skewWarns = logger.warn.mock.calls.filter(c => String(c[0]).includes('часы'));
            expect(skewWarns).toHaveLength(1);
        });
    });

    describe('processTelemetry', () => {
        test('processes telemetry data successfully', async () => {
            const telemetryData = {
                serial_number: 'SN-001',
                timestamp: new Date().toISOString(),
                metrics: { electricity_ph1: 220, amperage_ph1: 10 }
            };
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ electricity_ph1: 220, amperage_ph1: 10 }));

            const result = await metricService.processTelemetry(telemetryData);

            expect(result).toHaveProperty('controller_id', 1);
            expect(result).toHaveProperty('metric');
        });

        // AUD-037: public telemetry must reject an out-of-window timestamp. A future
        // (or far-past) stamp poisons downstream firstSeenAge math in alertService.
        // Only the public path rejects — authenticated createMetric still imports history.
        test('rejects a far-future timestamp with VALIDATION_ERROR', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            const future = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
            await expect(
                metricService.processTelemetry({ serial_number: 'SN-001', timestamp: future, metrics: {} })
            ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
            expect(Metric.create).not.toHaveBeenCalled();
        });

        test('rejects a far-past timestamp (>24h) with VALIDATION_ERROR', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
            await expect(
                metricService.processTelemetry({ serial_number: 'SN-001', timestamp: old, metrics: {} })
            ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        });

        test('rejects an unparseable timestamp with VALIDATION_ERROR', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            await expect(
                metricService.processTelemetry({ serial_number: 'SN-001', timestamp: 'not-a-date', metrics: {} })
            ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        });

        test('accepts a recent timestamp and defaults to NOW when omitted', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ humidity: 40 }));

            await expect(
                metricService.processTelemetry({ serial_number: 'SN-001', metrics: { humidity: 40 } })
            ).resolves.toHaveProperty('controller_id', 1);
            const arg = Metric.create.mock.calls[0][0];
            expect(arg.timestamp).toBeTruthy(); // defaulted to NOW
        });

        // [Q-10] Контроллер ищется один раз — по серийному номеру.
        test('looks the controller up once (no second findById)', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({ humidity: 40 }));

            await metricService.processTelemetry({ serial_number: 'SN-001', metrics: { humidity: 40 } });

            expect(Controller.findBySerialNumber).toHaveBeenCalledTimes(1);
            expect(Controller.findById).not.toHaveBeenCalled();
        });

        test('uses the controller resolved by the route (null → 404, no second lookup)', async () => {
            await expect(metricService.processTelemetry({ serial_number: 'SN-001' }, { controller: null }))
                .rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
            Metric.create.mockResolvedValue(storedRow({}));
            await metricService.processTelemetry({ serial_number: 'SN-001' }, { controller: mockController });
            expect(Controller.findBySerialNumber).not.toHaveBeenCalled();
        });

        test('throws CONTROLLER_NOT_FOUND when serial number not found', async () => {
            Controller.findBySerialNumber.mockResolvedValue(null);

            await expect(metricService.processTelemetry({ serial_number: 'UNKNOWN', metrics: {} })).rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
        });

        test('throws when serial_number is missing', async () => {
            await expect(
                metricService.processTelemetry({ metrics: {} })
            ).rejects.toThrow();
        });

        test('filters telemetry metrics to an allowlist — drops unknown/polluting keys [SEC-25]', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));

            await metricService.processTelemetry({
                serial_number: 'SN-001',
                metrics: { electricity_ph1: 220, evil_field: 'x', constructor: 'y' }
            });

            const arg = Metric.create.mock.calls[0][0];
            expect(arg).toHaveProperty('electricity_ph1', 220);
            expect(arg).not.toHaveProperty('evil_field');
            expect(Object.prototype.hasOwnProperty.call(arg, 'constructor')).toBe(false);
        });

        test('keeps allowlisted leak_sensor through telemetry [SEC-25]', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));

            await metricService.processTelemetry({
                serial_number: 'SN-001',
                metrics: { leak_sensor: true }
            });

            const arg = Metric.create.mock.calls[0][0];
            expect(arg).toHaveProperty('leak_sensor', true);
        });

        test('does not throw when metrics is omitted [SEC-25]', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));

            await expect(
                metricService.processTelemetry({ serial_number: 'SN-001' })
            ).resolves.toHaveProperty('controller_id', 1);
        });
    });

    // [TEL-1 / Q-23] Контракт телеметрии: всё, что не так, — одним списком.
    describe('processTelemetry — contract', () => {
        const reject = (body) => metricService.processTelemetry(body).then(
            () => { throw new Error('expected VALIDATION_ERROR'); },
            (err) => err
        );
        const fields = (err) => err.details.map((d) => `${d.field}:${d.code}`);

        test('rejects out-of-range and wrong-typed fields, listing every one', async () => {
            const err = await reject({
                serial_number: 'SN-001',
                metrics: { electricity_ph1: 1e300, humidity: 500, air_temp: '21', leak_sensor: 1, cold_water_pressure: -2 }
            });
            expect(err.code).toBe('VALIDATION_ERROR');
            expect(fields(err).sort()).toEqual([
                'metrics.air_temp:wrong_type',
                'metrics.cold_water_pressure:out_of_range',
                'metrics.electricity_ph1:out_of_range',
                'metrics.humidity:out_of_range',
                'metrics.leak_sensor:wrong_type',
            ]);
            const humidity = err.details.find((d) => d.field === 'metrics.humidity');
            expect(humidity).toMatchObject({ min: 0, max: 100, unit: '%' });
            expect(Controller.findBySerialNumber).not.toHaveBeenCalled();
            expect(Metric.create).not.toHaveBeenCalled();
        });

        test('NaN/Infinity cannot arrive as JSON numbers but are rejected as wrong_type', async () => {
            const err = await reject({ serial_number: 'SN-001', metrics: { amperage_ph1: Infinity } });
            expect(fields(err)).toEqual(['metrics.amperage_ph1:wrong_type']);
        });

        test('accepts the range boundaries and nulls ("no reading")', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));
            await expect(metricService.processTelemetry({
                serial_number: 'SN-001',
                metrics: { electricity_ph1: 0, electricity_ph2: 450, humidity: 100, air_temp: -55, amperage_ph1: null }
            })).resolves.toHaveProperty('controller_id', 1);
        });

        it.each([
            [{ metrics: {} }, 'serial_number:required'],
            [{ serial_number: '', metrics: {} }, 'serial_number:required'],
            [{ serial_number: 42 }, 'serial_number:invalid_format'],
            [{ serial_number: 'A'.repeat(51) }, 'serial_number:invalid_format'],
            [{ serial_number: 'SN 001' }, 'serial_number:invalid_format'],
            [{ serial_number: 'SN-001\nFORGED' }, 'serial_number:invalid_format'],
            [{ serial_number: 'SN-001', metrics: [] }, 'metrics:wrong_type'],
            [{ serial_number: 'SN-001', metrics: null }, 'metrics:wrong_type'],
        ])('rejects %p as %s', async (body, expected) => {
            expect(fields(await reject(body))).toEqual([expected]);
        });

        test('a 50-char serial of [A-Za-z0-9._-] is accepted', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));
            const serial = 'Ab0._-'.repeat(8) + 'xy';
            await metricService.processTelemetry({ serial_number: serial });
            expect(Controller.findBySerialNumber).toHaveBeenCalledWith(serial);
        });

        it.each([
            [1733480000000, 'number'],
            [null, 'null'],
            ['', 'empty string'],
            ['2026-12-06 10:00:00Z', 'space instead of T'],
            ['2026-12-06T10:00:00', 'no time zone'],
            ['2026-12-06', 'date only'],
            ['2026-02-30T10:00:00Z', 'impossible date'],
            ['2026-12-06T24:00:00Z', 'hour 24'],
        ])('rejects timestamp %p (%s) as invalid_format', async (timestamp) => {
            expect(fields(await reject({ serial_number: 'SN-001', timestamp }))).toEqual(['timestamp:invalid_format']);
        });

        test('accepts ISO-8601 with offset and fractional seconds', async () => {
            Controller.findBySerialNumber.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow({}));
            const local = new Date(Date.now() - 60 * 1000);
            const withOffset = new Date(local.getTime() + 5 * 3600 * 1000).toISOString().replace('Z', '+05:00');
            await expect(metricService.processTelemetry({ serial_number: 'SN-001', timestamp: withOffset }))
                .resolves.toHaveProperty('controller_id', 1);
        });

        test('future beyond +5 min and past beyond 24 h are out_of_window', async () => {
            const future = new Date(Date.now() + 6 * 60 * 1000).toISOString();
            const past = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
            expect(fields(await reject({ serial_number: 'SN-001', timestamp: future }))).toEqual(['timestamp:out_of_window']);
            expect(fields(await reject({ serial_number: 'SN-001', timestamp: past }))).toEqual(['timestamp:out_of_window']);
        });
    });

    // Отказ по вине устройства (422/404) — WARN, не ERROR: с серийником и
    // кодами полей (без значений) и не чаще раза в минуту на серийник.
    describe('processTelemetry — rejection logging', () => {
        const rejectLines = () => logger.warn.mock.calls.map((c) => String(c[0]))
            .filter((m) => m.startsWith('Телеметрия отклонена'));

        test('422: WARN with serial and field:code, no raw values, no ERROR', async () => {
            await expect(metricService.processTelemetry({
                serial_number: 'SN-LOG', metrics: { humidity: 512, air_temp: 'hot' }
            })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

            const [line] = rejectLines();
            expect(line).toContain('SN-LOG');
            expect(line).toContain('metrics.humidity:out_of_range');
            expect(line).toContain('metrics.air_temp:wrong_type');
            expect(line).not.toContain('512');
            expect(line).not.toContain('hot');
            expect(logger.error).not.toHaveBeenCalled();
        });

        test('unknown serial (404): WARN with serial', async () => {
            Controller.findBySerialNumber.mockResolvedValue(null);
            await expect(metricService.processTelemetry({ serial_number: 'SN-GHOST' }))
                .rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
            expect(rejectLines()[0]).toContain('SN-GHOST');
            expect(logger.error).not.toHaveBeenCalled();
        });

        test('throttled per serial: one line per minute, then the suppressed count', async () => {
            const now = jest.spyOn(Date, 'now');
            const t0 = Date.parse('2026-12-06T10:00:00Z');
            now.mockReturnValue(t0);
            const bad = (serial) => metricService.processTelemetry({ serial_number: serial, metrics: { humidity: 512 } }).catch(() => {});
            for (let i = 0; i < 5; i++) await bad('SN-SPAM');
            await bad('SN-OTHER');
            expect(rejectLines()).toHaveLength(2);

            now.mockReturnValue(t0 + 61 * 1000);
            await bad('SN-SPAM');
            const lines = rejectLines().filter((l) => l.includes('SN-SPAM'));
            expect(lines).toHaveLength(2);
            expect(lines[1]).toContain('4');   // 4 подавленных за прошедшую минуту
            now.mockRestore();
        });

        test('real failures stay ERROR', async () => {
            Controller.findBySerialNumber.mockRejectedValue(new Error('db down'));
            await expect(metricService.processTelemetry({ serial_number: 'SN-001' })).rejects.toThrow('db down');
            expect(logger.error).toHaveBeenCalled();
        });
    });

    describe('getMetricsByControllerId', () => {
        test('returns metrics for existing controller', async () => {
            const metrics = [mockMetric];
            Controller.findById.mockResolvedValue(mockController);
            Metric.findByControllerId.mockResolvedValue(metrics);

            const result = await metricService.getMetricsByControllerId(1);

            expect(result).toEqual(metrics);
        });

        test('throws CONTROLLER_NOT_FOUND when controller does not exist', async () => {
            Controller.findById.mockResolvedValue(null);

            await expect(metricService.getMetricsByControllerId(999)).rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
        });

        test('returns cached data when available', async () => {
            Controller.findById.mockResolvedValue(mockController);
            const cached = [mockMetric];
            cacheService.get.mockResolvedValue(cached);

            const result = await metricService.getMetricsByControllerId(1);

            expect(result).toEqual(cached);
            expect(Metric.findByControllerId).not.toHaveBeenCalled();
        });

        test('passes date filters to model', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.findByControllerId.mockResolvedValue([]);

            await metricService.getMetricsByControllerId(1, '2026-01-01', '2026-12-31');

            expect(Metric.findByControllerId).toHaveBeenCalledWith(1, '2026-01-01', '2026-12-31');
        });
    });

    describe('getAggregatedMetrics', () => {
        test('returns cached data when available', async () => {
            const cached = { count: 5, voltage: { avg: 220 } };
            cacheService.get.mockResolvedValue(cached);

            const result = await metricService.getAggregatedMetrics(1, '1h');

            expect(result).toEqual(cached);
        });

        // [S-INJ-2] Агрегаты считает SQL (Metric.aggregateByControllerId) по
        // всему периоду, а не JS по обрезанной LIMIT'ом сырой выборке.
        test('returns empty aggregation when no metrics exist', async () => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.aggregateByControllerId.mockResolvedValue({ count: 0, period: null });

            const result = await metricService.getAggregatedMetrics(1, '1h');

            expect(result.count).toBe(0);
            expect(Metric.findByControllerId).not.toHaveBeenCalled();
            expect(Metric.aggregateByControllerId).toHaveBeenCalledWith(
                1, expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/), expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
            );
        });

        test('throws CONTROLLER_NOT_FOUND for missing controller', async () => {
            Controller.findById.mockResolvedValue(null);

            await expect(metricService.getAggregatedMetrics(999, '1h')).rejects.toMatchObject({ code: 'CONTROLLER_NOT_FOUND' });
        });
    });

    describe('deleteMetric', () => {
        test('deletes metric and returns result', async () => {
            Metric.delete.mockResolvedValue(mockMetric);

            const result = await metricService.deleteMetric(1);

            expect(Metric.delete).toHaveBeenCalledWith(1);
            expect(result).toEqual(mockMetric);
        });

        test('returns null when metric not found', async () => {
            Metric.delete.mockResolvedValue(null);

            const result = await metricService.deleteMetric(999);

            expect(result).toBeNull();
        });

        test('invalidates caches after deletion', async () => {
            Metric.delete.mockResolvedValue(mockMetric);

            await metricService.deleteMetric(1);

            expect(cacheService.invalidatePattern).toHaveBeenCalled();
        });

        test('throws on DB error', async () => {
            Metric.delete.mockRejectedValue(new Error('DB error'));

            await expect(metricService.deleteMetric(1)).rejects.toThrow('DB error');
        });
    });

    describe('validateMetricData', () => {
        // AUD-004: validate the REAL metric columns (electricity_ph*, amperage_ph*,
        // *_pressure/_temp, air_temp, humidity), not the phantom voltage/power/
        // temperature fields. All failures are tagged VALIDATION_ERROR so the
        // controller maps them to 400 instead of a 500 from the pg numeric cast.
        test('throws VALIDATION_ERROR when controller_id is missing', () => {
            expect(() => metricService.validateMetricData({}))
                .toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
        });

        // admin POST /api/metrics с controller_id: "abc" падал 500-й со стеком
        // (pg не приводил строку к integer). Теперь — 422 до обращения к БД.
        it.each(['abc', -1, 0, 1.5, '12abc', 2147483648, true])('rejects controller_id=%p', async (controller_id) => {
            await expect(metricService.createMetric({ controller_id, humidity: 40 }))
                .rejects.toMatchObject({
                    code: 'VALIDATION_ERROR',
                    details: [expect.objectContaining({ field: 'controller_id', code: 'invalid_format' })]
                });
            expect(Controller.findById).not.toHaveBeenCalled();
        });

        it.each([7, '7'])('accepts controller_id=%p', (controller_id) => {
            expect(() => metricService.validateMetricData({ controller_id })).not.toThrow();
        });

        test('throws VALIDATION_ERROR when a real numeric field is non-numeric', () => {
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                electricity_ph1: 'not-a-number'
            })).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                amperage_ph2: 'NaN'
            })).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
        });

        test('accepts boolean leak_sensor (not numeric-validated)', () => {
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                leak_sensor: true
            })).not.toThrow();
        });

        test('accepts a numeric humidity reading', () => {
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                humidity: 55.5
            })).not.toThrow();
        });

        test('throws VALIDATION_ERROR when timestamp is invalid', () => {
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                timestamp: 'not-a-date'
            })).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
        });

        test('passes with valid real-field data', () => {
            expect(() => metricService.validateMetricData({
                controller_id: 1,
                electricity_ph1: 220,
                amperage_ph1: 10,
                air_temp: 21.4,
                timestamp: new Date().toISOString()
            })).not.toThrow();
        });

        // Метка admin-пути — по правилам телеметрии: 2099 год переполнял
        // INTEGER-расхождение часов, UPDATE контроллера падал (проглатывался
        // warn'ом, API отвечал 201), а строка навсегда становилась «последней».
        it.each([
            ['2099-01-01T00:00:00Z', 'out_of_window'],
            ['2099-01-01', 'invalid_format'],
            ['2026-12-06T10:00:00', 'invalid_format'],
        ])('admin timestamp %p → %s', async (timestamp, code) => {
            await expect(metricService.createMetric({ controller_id: 1, humidity: 40, timestamp }))
                .rejects.toMatchObject({ code: 'VALIDATION_ERROR', details: [expect.objectContaining({ field: 'timestamp', code })] });
            expect(Metric.create).not.toHaveBeenCalled();
        });
    });

    // [R2-06] detectAnomalies removed (phantom fields, unpersisted output).
    // [S-INJ-2] aggregateMetrics (JS) удалён — агрегация в SQL, см.
    // Metric.aggregateByControllerId и tests/jest/db/metricRangeAggregate.db.test.js.
    describe('getAggregatedMetrics passes the SQL aggregate through unchanged', () => {
        test('returns what the model computed (shape owned by the model)', async () => {
            Controller.findById.mockResolvedValue(mockController);
            const agg = { count: 2, period: { start: 'a', end: 'b' }, electricity_ph1: { min: 220, max: 230, avg: 225, count: 2 } };
            Metric.aggregateByControllerId.mockResolvedValue(agg);

            const result = await metricService.getAggregatedMetrics(1, '1h');

            expect(result).toBe(agg);
            expect(result.voltage).toBeUndefined();
        });
    });

    describe('getLastMetricsForAllControllers', () => {
        test('returns data from cache when available', async () => {
            const cachedMetrics = [mockMetric];
            cacheService.get.mockResolvedValue(cachedMetrics);

            const result = await metricService.getLastMetricsForAllControllers();

            expect(result).toEqual(cachedMetrics);
            expect(Metric.findLastForAllControllers).not.toHaveBeenCalled();
        });

        test('fetches from DB and caches on miss', async () => {
            const metrics = [mockMetric];
            Metric.findLastForAllControllers.mockResolvedValue(metrics);

            const result = await metricService.getLastMetricsForAllControllers();

            expect(Metric.findLastForAllControllers).toHaveBeenCalled();
            expect(cacheService.set).toHaveBeenCalled();
            expect(result).toEqual(metrics);
        });

        test('throws on DB error', async () => {
            Metric.findLastForAllControllers.mockRejectedValue(new Error('DB error'));

            await expect(metricService.getLastMetricsForAllControllers()).rejects.toThrow('DB error');
        });
    });

    describe('getAggregatedMetrics - timeFrame variants', () => {
        beforeEach(() => {
            Controller.findById.mockResolvedValue(mockController);
            Metric.aggregateByControllerId.mockResolvedValue({ count: 0, period: null });
        });

        const spanHours = () => {
            const [, from, to] = Metric.aggregateByControllerId.mock.calls.at(-1);
            return (Date.parse(to) - Date.parse(from)) / 3_600_000;
        };

        test('uses 24h time frame', async () => {
            const result = await metricService.getAggregatedMetrics(1, '24h');

            expect(result.count).toBe(0);
            expect(spanHours()).toBeCloseTo(24, 0);
        });

        test('uses 7d time frame', async () => {
            const result = await metricService.getAggregatedMetrics(1, '7d');

            expect(result.count).toBe(0);
            expect(spanHours()).toBeCloseTo(24 * 7, 0);
        });

        test('uses default (1h) time frame for unknown value', async () => {
            const result = await metricService.getAggregatedMetrics(1, 'unknown');

            expect(result.count).toBe(0);
            expect(spanHours()).toBeCloseTo(1, 0);
        });
    });

    // ARCH-103: Tests updated for real batched DELETE implementation
    describe('cleanupOldMetrics', () => {
        test('returns cleanup result with default 90 days', async () => {
            Metric.deleteOlderThan.mockResolvedValue(42);

            const result = await metricService.cleanupOldMetrics();

            expect(Metric.deleteOlderThan).toHaveBeenCalledWith(expect.any(Date));
            expect(result.deletedCount).toBe(42);
            expect(result.message).toContain('90 days');
            expect(result.cutoffDate).toBeTruthy();
        });

        test('returns cleanup result with custom days', async () => {
            Metric.deleteOlderThan.mockResolvedValue(10);

            const result = await metricService.cleanupOldMetrics(7);

            expect(result.message).toContain('7 days');
            expect(result.deletedCount).toBe(10);
        });

        test('returns valid ISO date string as cutoffDate', async () => {
            Metric.deleteOlderThan.mockResolvedValue(0);

            const result = await metricService.cleanupOldMetrics(10);

            expect(() => new Date(result.cutoffDate)).not.toThrow();
            expect(isNaN(Date.parse(result.cutoffDate))).toBe(false);
        });
    });

    describe('invalidateMetricCaches - error path', () => {
        test('does not throw when cache invalidation fails', async () => {
            cacheService.invalidatePattern.mockRejectedValue(new Error('Cache error'));

            await expect(metricService.invalidateMetricCaches(1)).resolves.not.toThrow();
        });

        test('does not throw when invalidate fails without controllerId', async () => {
            cacheService.invalidatePattern.mockRejectedValue(new Error('Cache error'));

            await expect(metricService.invalidateMetricCaches()).resolves.not.toThrow();
        });
    });

    describe('createMetric - controller status update error', () => {
        test('continues even when controller status update fails', async () => {
            const metricData = { controller_id: 1, humidity: 40 };
            Controller.findById.mockResolvedValue(mockController);
            Metric.create.mockResolvedValue(storedRow(metricData));
            Controller.recordTelemetry.mockRejectedValue(new Error('Status update failed'));

            const result = await metricService.createMetric(metricData);

            // Should still return the created metric despite status update failure
            expect(result).toHaveProperty('metric_id', 2);
        });
    });
});
