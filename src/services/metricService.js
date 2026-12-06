const Metric = require('../models/Metric');
const Controller = require('../models/Controller');
const logger = require('../utils/logger');
const cacheService = require('./cacheService');
const alertEvents = require('../events/alertEvents');
const { ALERT_RECENT_WINDOW_SECONDS } = require('./alert/alertConstants');

const {
    TELEMETRY_RANGES,
    isValidSerialNumber,
    SERIAL_NUMBER_MAX_LENGTH,
    TIMESTAMP_PATTERN,
    TIMESTAMP_MAX_FUTURE_SECONDS,
    TIMESTAMP_MAX_PAST_SECONDS,
    LIVE_SKEW_TOLERANCE_SECONDS,
    CLOCK_SKEW_WINDOW_SECONDS,
} = require('../config/telemetryContract');

// [SEC-25] Allowlist of metric fields accepted from public telemetry.
// `POST /api/metrics/telemetry` is unauthenticated, so spreading the raw
// `metrics` object risks prototype pollution / log-injection / unexpected
// columns. [TEL-1] The list IS the contract table — one source for the field
// names, types and ranges (src/config/telemetryContract.js).
const ALLOWED_METRIC_FIELDS = Object.keys(TELEMETRY_RANGES);

// [TEL-1] Ошибки по полям в форме канонического `error.details`
// (`{ field, message }`) плюс машинные `code`, а для диапазона — границы и
// единица. Сырое значение в ответ и в лог не попадает.
function metricFieldErrors(values, prefix = '') {
    const details = [];
    for (const field of ALLOWED_METRIC_FIELDS) {
        const value = values[field];
        if (value === undefined || value === null) continue; // «нет показания»
        const spec = TELEMETRY_RANGES[field];
        const name = `${prefix}${field}`;
        if (spec.type === 'boolean') {
            if (typeof value !== 'boolean') {
                details.push({ field: name, code: 'wrong_type', message: 'Ожидается true или false' });
            }
        } else if (typeof value !== 'number' || !Number.isFinite(value)) {
            details.push({ field: name, code: 'wrong_type', message: 'Ожидается число' });
        } else if (value < spec.min || value > spec.max) {
            details.push({
                field: name,
                code: 'out_of_range',
                message: `Вне физического диапазона ${spec.min}…${spec.max} ${spec.unit}`,
                min: spec.min,
                max: spec.max,
                unit: spec.unit,
            });
        }
    }
    return details;
}

// [Q-23 / AUD-037] Метка времени телеметрии: строка ISO-8601 с поясом или
// отсутствие поля (тогда — время сервера). Возвращает ошибку по полю или null.
// V8 молча переносит 30 февраля на 2 марта и принимает 24:00 — такие даты от
// прошивки — мусор, а не время. Сверяем календарную дату с ней же после разбора.
const isRealCalendarDate = (iso) => {
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDate() === d && Number(iso.slice(11, 13)) < 24;
};

function timestampError(timestamp) {
    if (timestamp === undefined) return null;
    if (typeof timestamp !== 'string' || !TIMESTAMP_PATTERN.test(timestamp)
        || Number.isNaN(Date.parse(timestamp)) || !isRealCalendarDate(timestamp)) {
        return { field: 'timestamp', code: 'invalid_format', message: 'Ожидается строка ISO-8601 с поясом, например 2026-12-01T10:00:00Z' };
    }
    const ts = Date.parse(timestamp);
    const now = Date.now();
    if (ts > now + TIMESTAMP_MAX_FUTURE_SECONDS * 1000 || ts < now - TIMESTAMP_MAX_PAST_SECONDS * 1000) {
        return {
            field: 'timestamp',
            code: 'out_of_window',
            message: `Метка вне окна приёма: не старше ${TIMESTAMP_MAX_PAST_SECONDS} с и не позже чем через ${TIMESTAMP_MAX_FUTURE_SECONDS} с от времени сервера`,
        };
    }
    return null;
}

function validationError(message, details) {
    const err = new Error(message);
    err.code = 'VALIDATION_ERROR';
    err.details = details;
    return err;
}

// [Q-07] received_at − timestamp, целые секунды. > 0 — сэмпл пришёл позже своей
// метки (доставка, досылка или отстающие часы). Метка проверена окном приёма,
// но столбец INTEGER, поэтому значение ещё и зажимается в его диапазон: выход
// за него ронял бы UPDATE контроллера.
const PG_INT_MIN = -2147483648;
const PG_INT_MAX = 2147483647;
const clockSkewSeconds = (row) => {
    const ms = new Date(row.received_at).getTime() - new Date(row.timestamp).getTime();
    return Number.isFinite(ms) ? Math.min(PG_INT_MAX, Math.max(PG_INT_MIN, Math.round(ms / 1000))) : null;
};

// Положительное целое в диапазоне INTEGER; число или строка из цифр.
const isControllerId = (v) => {
    const n = typeof v === 'string' && /^\d{1,10}$/.test(v) ? Number(v) : v;
    return Number.isInteger(n) && n > 0 && n <= PG_INT_MAX;
};

// Отказ по вине отправителя (422/404) — WARN, не ERROR: это ошибка устройства,
// а не сервера. Строка — с серийным номером (формат уже проверен) и кодами
// полей, без значений; не чаще раза в минуту на серийник, с числом подавленных.
// Невалидные серийники делят один ключ. ponytail: Map в памяти процесса,
// очищается целиком при переполнении — для лога этого достаточно.
const REJECT_LOG_INTERVAL_MS = 60 * 1000;
const REJECT_LOG_MAX_KEYS = 10000;
const rejectLog = new Map();

function logTelemetryRejection(serial, error) {
    const key = isValidSerialNumber(serial) ? serial : '(невалидный)';
    const now = Date.now();
    const entry = rejectLog.get(key);
    if (entry && now - entry.at < REJECT_LOG_INTERVAL_MS) {
        entry.suppressed += 1;
        return;
    }
    if (!entry && rejectLog.size >= REJECT_LOG_MAX_KEYS) rejectLog.clear();
    const suppressed = entry ? entry.suppressed : 0;
    rejectLog.set(key, { at: now, suppressed: 0 });
    const what = error.code === 'CONTROLLER_NOT_FOUND'
        ? '404 неизвестный серийный номер'
        : `422 ${(error.details || []).map((d) => `${d.field}:${d.code}`).join(', ')}`;
    logger.warn(
        `Телеметрия отклонена serial=${key}: ${what}` +
        (suppressed > 0 ? ` (ещё ${suppressed} отказов за минуту подавлено)` : '')
    );
}

const outsideTolerance = (skew) => skew != null && Math.abs(skew) > LIVE_SKEW_TOLERANCE_SECONDS;

// [S-INJ-2] Канонический вид даты для ключа кэша; «нет даты» — литерал.
const canonicalDate = (d) => {
    if (!d) return 'all';
    const t = Date.parse(d);
    return Number.isNaN(t) ? String(d) : new Date(t).toISOString();
};

class MetricService {
    constructor() {
        this.cachePrefix = 'metric';
        this.defaultCacheTTL = 60; // 1 минута для метрик
        this.realtimeCacheTTL = 30; // 30 секунд для real-time данных
        // [TEL-1] Здесь жила вторая таблица «порогов» (voltage 200–250 и т.п.)
        // с updateThresholds — её не читал никто. Диапазоны показаний —
        // config/telemetryContract.js, пороги алертов — config/thresholds.js.
    }

    // Получить все метрики с пагинацией и кэшированием
    async getAllMetrics(page = 1, limit = 10, sort = 'timestamp', order = 'desc') {
        try {
            const cacheKey = `${this.cachePrefix}:list:${page}:${limit}:${sort}:${order}`;

            // Для метрик используем короткий TTL
            const cached = await cacheService.get(cacheKey, { ttl: this.defaultCacheTTL });
            if (cached) {
                logger.debug(`Metrics list получен из кэша: ${cacheKey}`);
                return cached;
            }

            const result = await Metric.findAll(page, limit, sort, order);

            // Сохраняем в кэш
            await cacheService.set(cacheKey, result, { ttl: this.defaultCacheTTL });

            logger.info(`Получено ${result.data?.length || 0} метрик (страница ${page})`);
            return result;
        } catch (error) {
            logger.error(`Ошибка получения списка метрик: ${error.message}`);
            throw error;
        }
    }

    // Получить метрику по ID
    async getMetricById(id) {
        try {
            const cacheKey = `${this.cachePrefix}:${id}`;

            const cached = await cacheService.get(cacheKey, { ttl: this.defaultCacheTTL });
            if (cached) {
                logger.debug(`Metric ${id} получена из кэша`);
                return cached;
            }

            const metric = await Metric.findById(id);
            if (!metric) {
                logger.warn(`Метрика с ID ${id} не найдена`);
                return null;
            }

            // Сохраняем в кэш
            await cacheService.set(cacheKey, metric, { ttl: this.defaultCacheTTL });

            return metric;
        } catch (error) {
            logger.error(`Ошибка получения метрики ${id}: ${error.message}`);
            throw error;
        }
    }

    // Получить последние метрики для всех контроллеров
    async getLastMetricsForAllControllers() {
        try {
            const cacheKey = `${this.cachePrefix}:last_all_controllers`;

            // Очень короткий TTL для актуальных данных
            const cached = await cacheService.get(cacheKey, { ttl: this.realtimeCacheTTL });
            if (cached) {
                logger.debug('Last metrics for all controllers получены из кэша');
                return cached;
            }

            const metrics = await Metric.findLastForAllControllers();

            // Сохраняем в кэш
            await cacheService.set(cacheKey, metrics, { ttl: this.realtimeCacheTTL });

            logger.info(`Получено ${metrics.length} последних метрик для контроллеров`);
            return metrics;
        } catch (error) {
            logger.error(`Ошибка получения последних метрик для всех контроллеров: ${error.message}`);
            throw error;
        }
    }

    // Получить метрики по ID контроллера
    async getMetricsByControllerId(controllerId, startDate, endDate) {
        try {
            // Проверяем существование контроллера
            const controller = await Controller.findById(controllerId);
            if (!controller) {
                const error = new Error('Контроллер не найден');
                error.code = 'CONTROLLER_NOT_FOUND';
                throw error;
            }

            // [S-INJ-2] Ключ — из канонических ISO-границ: `2026-01-01` и
            // `2026-01-01T00:00:00.000Z` — один и тот же запрос, а не две записи
            // в кэше. Границы уже проверены validateMetricsRange на маршруте.
            const cacheKey = `${this.cachePrefix}:controller:${controllerId}:${canonicalDate(startDate)}:${canonicalDate(endDate)}`;

            const cached = await cacheService.get(cacheKey, { ttl: this.defaultCacheTTL });
            if (cached) {
                logger.debug(`Metrics for controller ${controllerId} получены из кэша`);
                return cached;
            }

            // LIMIT = Metric.MAX_ROWS всегда (S-INJ-2); потребитель видит
            // обрезку по длине массива — контроллер ставит X-Metrics-Truncated.
            const metrics = await Metric.findByControllerId(controllerId, startDate, endDate);

            // Сохраняем в кэш
            await cacheService.set(cacheKey, metrics, { ttl: this.defaultCacheTTL });

            logger.info(`Получено ${metrics.length} метрик для контроллера ${controllerId}`);
            return metrics;
        } catch (error) {
            logger.error(`Ошибка получения метрик контроллера ${controllerId}: ${error.message}`);
            throw error;
        }
    }

    // Создать новую метрику с валидацией и обновлением статуса контроллера.
    // [Q-10] controllerChecked — вызывающий уже нашёл контроллер (телеметрия
    // ищет его по серийному номеру): второй поиск того же контроллера не нужен.
    async createMetric(metricData, { controllerChecked = false } = {}) {
        try {
            this.validateMetricData(metricData);

            const controllerId = metricData.controller_id;
            if (!controllerChecked) {
                const controller = await Controller.findById(controllerId);
                if (!controller) {
                    const error = new Error('Контроллер не найден');
                    error.code = 'CONTROLLER_NOT_FOUND';
                    throw error;
                }
            }

            const newMetric = await Metric.create(metricData);

            // [Q-07] Проверки запускает сэмпл, чья метка устройства ещё внутри
            // окна шлюзов (NOW() − ALERT_RECENT_WINDOW_SECONDS): авария,
            // доставленная мостом с опозданием на минуты, остаётся аварией.
            // Старше окна — досылка истории или часы, ушедшие назад: шлюз такой
            // сэмпл всё равно не увидит, проверять нечего. Допуск ±120 с — только
            // для видимости расхождения часов (лог и гейдж), не для алертов.
            const skew = clockSkewSeconds(newMetric);
            const recent = skew == null || skew <= ALERT_RECENT_WINDOW_SECONDS;

            await this._recordControllerTelemetry(controllerId, skew);

            // [Q-10] Кэши метрик НЕ сбрасываются на каждый сэмпл: три
            // invalidatePattern (полный SCAN Redis каждый) на горячем пути, а
            // кэш списка при телеметрии раз в несколько секунд не попадал
            // никогда. Выдача отстаёт не больше чем на TTL своего ключа (30–60 с).

            if (recent) {
                this._emitAlertChecks(controllerId, metricData, newMetric.metric_id);
            }

            logger.info(`Создана новая метрика для контроллера ${controllerId} (ID: ${newMetric.metric_id})`);
            return newMetric;
        } catch (error) {
            // Отказ по данным — ответ 4xx, не сбой сервера; телеметрия пишет
            // свою строку отказа сама (logTelemetryRejection).
            if (error.code === 'VALIDATION_ERROR' || error.code === 'CONTROLLER_NOT_FOUND') {
                if (!controllerChecked) logger.warn(`Метрика отклонена: ${error.message}`);
            } else {
                logger.error(`Ошибка создания метрики: ${error.message}`);
            }
            throw error;
        }
    }

    // [Q-06/Q-07] Один условный UPDATE на сэмпл (Controller.recordTelemetry) и
    // лог только на переходах — не на каждом сэмпле. Сбой отметки сэмпл не
    // теряет: метрика уже записана.
    async _recordControllerTelemetry(controllerId, skew) {
        try {
            const row = await Controller.recordTelemetry(controllerId, skew, CLOCK_SKEW_WINDOW_SECONDS);
            if (!row) return;
            if (row.prev_status === 'offline' && row.status === 'online') {
                logger.info(`Контроллер ${controllerId}: телеметрия пошла, offline → online`);
            }
            const wasOut = outsideTolerance(row.prev_clock_skew_seconds);
            const isOut = outsideTolerance(row.clock_skew_seconds);
            if (isOut && !wasOut) {
                logger.warn(
                    `Контроллер ${controllerId}: часы расходятся с сервером на ${row.clock_skew_seconds} с ` +
                    `(допуск ±${LIVE_SKEW_TOLERANCE_SECONDS} с; либо мост доставляет с опозданием или досылает ` +
                    `историю) — сэмплы, чья метка старше ${ALERT_RECENT_WINDOW_SECONDS} с, алертов не поднимают`
                );
            } else if (wasOut && !isOut) {
                logger.info(`Контроллер ${controllerId}: часы снова в допуске (${row.clock_skew_seconds} с)`);
            }
        } catch (statusError) {
            logger.warn(`Не удалось отметить телеметрию контроллера ${controllerId}: ${statusError.message}`);
        }
    }

    // [B-005] Автозапуск проверок алертов по свежему сэмплу. Fire-and-forget:
    // приём телеметрии не ждёт проверок, ошибки слушателей логируются внутри.
    // Эмиттер фильтрует только NULL — пороги и устойчивость решают слушатели
    // (alertService.checkLeak/checkVoltage/checkHeating) по thresholds.js.
    _emitAlertChecks(controllerId, metric, metricId) {
        const checks = [];
        if (metric.leak_sensor === true) checks.push(alertEvents.EVENTS.LEAK_CHECK);
        if (metric.electricity_ph1 != null || metric.electricity_ph2 != null || metric.electricity_ph3 != null) {
            checks.push(alertEvents.EVENTS.VOLTAGE_CHECK);
        }
        if (metric.hot_water_in_temp != null) checks.push(alertEvents.EVENTS.HEATING_CHECK);
        for (const event of checks) {
            try {
                alertEvents.emit(event, { controllerId, metricId });
            } catch (emitErr) {
                logger.warn(`Не удалось опубликовать ${event} для контроллера ${controllerId}: ${emitErr.message}`);
            }
        }
    }

    // Обработка телеметрии от контроллеров.
    // [TEL-1/Q-23] Весь контракт проверяется здесь и за один проход: ответ 422
    // перечисляет ВСЕ поля с ошибками, а не первое из них.
    // [Q-23] options.controller — контроллер, уже найденный по serial_number
    // перед лимитом по серийному номеру (null — не найден); без него ищем здесь.
    async processTelemetry(telemetryData, options = {}) {
        try {
            const { serial_number, timestamp, metrics } = telemetryData;

            const details = [];
            if (serial_number === undefined || serial_number === null || serial_number === '') {
                details.push({ field: 'serial_number', code: 'required', message: 'Серийный номер контроллера обязателен' });
            } else if (!isValidSerialNumber(serial_number)) {
                details.push({
                    field: 'serial_number',
                    code: 'invalid_format',
                    message: `До ${SERIAL_NUMBER_MAX_LENGTH} символов: латиница, цифры, точка, подчёркивание, дефис`,
                });
            }
            const tsError = timestampError(timestamp);
            if (tsError) details.push(tsError);

            // metrics опционален, но если передан — объект показаний.
            let rawMetrics = {};
            if (metrics !== undefined) {
                if (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics)) {
                    details.push({ field: 'metrics', code: 'wrong_type', message: 'Ожидается объект показаний' });
                } else {
                    rawMetrics = metrics;
                }
            }
            // [SEC-25] Только поля контракта и только собственные свойства.
            // Незнакомые ключи отбрасываются молча (совместимость вперёд).
            const filteredMetrics = Object.fromEntries(
                ALLOWED_METRIC_FIELDS
                    .filter((k) => Object.prototype.hasOwnProperty.call(rawMetrics, k))
                    .map((k) => [k, rawMetrics[k]])
            );
            details.push(...metricFieldErrors(filteredMetrics, 'metrics.'));

            if (details.length > 0) {
                throw validationError('Телеметрия не соответствует контракту', details);
            }

            // Находим контроллер по серийному номеру (формат уже проверен —
            // эхо в 404 и в логе безопасно).
            const controller = options.controller !== undefined
                ? options.controller
                : await Controller.findBySerialNumber(serial_number);
            if (!controller) {
                const error = new Error(`Контроллер с серийным номером ${serial_number} не найден`);
                error.code = 'CONTROLLER_NOT_FOUND';
                throw error;
            }

            const metricData = {
                controller_id: controller.controller_id,
                timestamp: timestamp || new Date().toISOString(),
                ...filteredMetrics
            };

            const newMetric = await this.createMetric(metricData, { controllerChecked: true });

            logger.debug(`Телеметрия обработана для контроллера ${serial_number} (ID: ${controller.controller_id})`);

            return {
                message: 'Телеметрия успешно обработана',
                controller_id: controller.controller_id,
                metric: newMetric
            };
        } catch (error) {
            if (error.code === 'VALIDATION_ERROR' || error.code === 'CONTROLLER_NOT_FOUND') {
                logTelemetryRejection(telemetryData && telemetryData.serial_number, error);
            } else {
                logger.error(`Ошибка обработки телеметрии: ${error.message}`);
            }
            throw error;
        }
    }

    // Удалить метрику
    async deleteMetric(id) {
        try {
            const result = await Metric.delete(id);

            if (!result) {
                logger.warn(`Метрика с ID ${id} не найдена для удаления`);
                return null;
            }

            // Инвалидируем кэши
            await this.invalidateMetricCaches();

            logger.info(`Удалена метрика ${id}`);
            return result;
        } catch (error) {
            logger.error(`Ошибка удаления метрики ${id}: ${error.message}`);
            throw error;
        }
    }

    // Получить агрегированные метрики для контроллера
    async getAggregatedMetrics(controllerId, timeFrame = '1h') {
        try {
            const cacheKey = `${this.cachePrefix}:aggregated:${controllerId}:${timeFrame}`;

            const cached = await cacheService.get(cacheKey, { ttl: this.defaultCacheTTL });
            if (cached) {
                logger.debug(`Aggregated metrics for controller ${controllerId} получены из кэша`);
                return cached;
            }

            // Определяем временной диапазон
            const endDate = new Date();
            const startDate = new Date();

            switch (timeFrame) {
                case '1h':
                    startDate.setHours(endDate.getHours() - 1);
                    break;
                case '24h':
                    startDate.setHours(endDate.getHours() - 24);
                    break;
                case '7d':
                    startDate.setDate(endDate.getDate() - 7);
                    break;
                default:
                    startDate.setHours(endDate.getHours() - 1);
            }

            // [S-INJ-2] Агрегаты считает SQL по всему периоду. Раньше сюда шла
            // сырая выборка через getMetricsByControllerId и JS-агрегация —
            // с LIMIT на сырых строках статистика за неделю считалась бы по
            // последним 5000 и теряла старые экстремумы.
            const controller = await Controller.findById(controllerId);
            if (!controller) {
                const error = new Error('Контроллер не найден');
                error.code = 'CONTROLLER_NOT_FOUND';
                throw error;
            }
            const aggregated = await Metric.aggregateByControllerId(
                controllerId,
                startDate.toISOString(),
                endDate.toISOString()
            );

            // Сохраняем в кэш
            await cacheService.set(cacheKey, aggregated, { ttl: this.defaultCacheTTL });

            return aggregated;
        } catch (error) {
            logger.error(`Ошибка получения агрегированных метрик для контроллера ${controllerId}: ${error.message}`);
            throw error;
        }
    }

    // ARCH-103: Metrics retention — batched DELETE for old metrics
    async cleanupOldMetrics(daysToKeep = 90) {
        try {
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

            const deletedCount = await Metric.deleteOlderThan(cutoffDate);

            logger.info(`Cleanup: deleted ${deletedCount} metrics older than ${daysToKeep} days (cutoff: ${cutoffDate.toISOString()})`);

            return {
                message: `Deleted ${deletedCount} metrics older than ${daysToKeep} days`,
                deletedCount,
                cutoffDate: cutoffDate.toISOString()
            };
        } catch (error) {
            logger.error(`Ошибка очистки старых метрик: ${error.message}`);
            throw error;
        }
    }

    // Валидация данных метрики (общая для телеметрии и admin POST /metrics).
    // [AUD-004/TEL-1] Все отказы — VALIDATION_ERROR с `details` по полям; типы
    // и физические диапазоны — из контракта телеметрии.
    validateMetricData(data) {
        const details = [];
        if (data.controller_id === undefined || data.controller_id === null || data.controller_id === '') {
            details.push({ field: 'controller_id', code: 'required', message: 'ID контроллера обязателен' });
        } else if (!isControllerId(data.controller_id)) {
            // admin POST /api/metrics: "abc" доходил до pg и падал 500-й.
            details.push({ field: 'controller_id', code: 'invalid_format', message: 'Ожидается положительное целое' });
        }
        details.push(...metricFieldErrors(data));
        // Метка — по тем же правилам, что у телеметрии (формат, пояс, окно):
        // метка из 2099 года на admin-пути переполняла расхождение часов и
        // становилась «последним сэмплом» контроллера навсегда.
        const tsError = timestampError(data.timestamp);
        if (tsError) details.push(tsError);
        if (details.length > 0) {
            throw validationError('Метрика не прошла проверку', details);
        }
    }

    // [R2-06] Removed detectAnomalies — it inspected phantom fields
    // (voltage/amperage/temperature, absent from the metrics schema), never fired on
    // real telemetry, and its `anomalies` output was neither persisted nor read.
    // Live anomaly detection is the event-bus checker path (checkVoltage/checkLeak/…).

    // [S-INJ-2] aggregateMetrics (JS по сырой выборке) удалён: агрегаты считает
    // Metric.aggregateByControllerId в SQL по всему периоду. Форма ответа та же.

    // Инвалидация кэшей метрик
    async invalidateMetricCaches(controllerId = null) {
        try {
            // Общие кэши
            await cacheService.invalidatePattern(`${this.cachePrefix}:list:`);
            await cacheService.invalidate(`${this.cachePrefix}:last_all_controllers`);

            // Кэши конкретного контроллера
            if (controllerId) {
                await cacheService.invalidatePattern(`${this.cachePrefix}:controller:${controllerId}:`);
                await cacheService.invalidatePattern(`${this.cachePrefix}:aggregated:${controllerId}:`);
            }
        } catch (error) {
            logger.warn(`Ошибка инвалидации кэшей метрик: ${error.message}`);
        }
    }
}

module.exports = new MetricService();