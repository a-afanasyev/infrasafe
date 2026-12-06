const metricService = require('../services/metricService');
const logger = require('../utils/logger');
const { sendNotFound, sendError } = require('../utils/apiResponse');
const { validatePagination, validateSortOrder } = require('../utils/queryValidation');
const { metricsQuery } = require('../config/thresholds');
const { isValidSerialNumber } = require('../config/telemetryContract');
const Controller = require('../models/Controller');

// [S-INJ-2] Диапазон — из validateMetricsRange (канонические ISO-границы);
// без middleware (прямой вызов в тестах) — как раньше, из query.
const rangeOf = (req) => (req.metricsRange
    ? [req.metricsRange.start, req.metricsRange.end]
    : [req.query.startDate, req.query.endDate]);

// [S-INJ-2] Сырая выдача ограничена metricsQuery.maxRows; потребителю это
// видно заголовком, тело остаётся массивом (форма ответа не меняется).
const markTruncated = (res, rows) => {
    if (Array.isArray(rows) && rows.length >= metricsQuery.maxRows) {
        res.set('X-Metrics-Truncated', 'true');
        res.set('X-Metrics-Limit', String(metricsQuery.maxRows));
    }
};

// [TEL-1] Тело понятно, значения — нет: 422, а не 400. Перечень полей —
// в error.details (канонический конверт, src/utils/apiResponse.js).
const sendValidationError = (res, error) =>
    sendError(res, 422, error.message, { code: 'VALIDATION_ERROR', details: error.details });

// Получить все метрики
const getAllMetrics = async (req, res, next) => {
    try {
        const { page, limit, sort, order } = req.query;
        // [SEC-33] clamp + whitelist at the boundary so no tainted page/limit/sort/order
        // reaches the cache-key log or the ORDER BY interpolation downstream.
        const { pageNum, limitNum } = validatePagination(page, limit, 10);
        const { validSort, validOrder } = validateSortOrder('metrics', sort, order);
        const result = await metricService.getAllMetrics(Number(pageNum), Number(limitNum), validSort, validOrder);
        return res.status(200).json(result);
    } catch (error) {
        logger.error(`Error in getAllMetrics: ${error.message}`);
        next(error);
    }
};

// Получить метрику по ID
const getMetricById = async (req, res, next) => {
    try {
        const { id } = req.params;
        const metric = await metricService.getMetricById(id);

        if (!metric) {
            return sendNotFound(res, 'Metric not found');
        }

        return res.status(200).json(metric);
    } catch (error) {
        logger.error(`Error in getMetricById: ${error.message}`);
        next(error);
    }
};

// Получить последние метрики для всех контроллеров
const getLastMetricsForAllControllers = async (req, res, next) => {
    try {
        const metrics = await metricService.getLastMetricsForAllControllers();
        return res.status(200).json(metrics);
    } catch (error) {
        logger.error(`Error in getLastMetricsForAllControllers: ${error.message}`);
        next(error);
    }
};

// Получить метрики по ID контроллера
const getMetricsByControllerId = async (req, res, next) => {
    try {
        const { controllerId } = req.params;
        const [startDate, endDate] = rangeOf(req);

        const metrics = await metricService.getMetricsByControllerId(controllerId, startDate, endDate);
        markTruncated(res, metrics);
        return res.status(200).json(metrics);
    } catch (error) {
        if (error.code === 'CONTROLLER_NOT_FOUND') {
            return sendNotFound(res, error.message);
        }

        logger.error(`Error in getMetricsByControllerId: ${error.message}`);
        next(error);
    }
};

// Создать новую метрику
const createMetric = async (req, res, next) => {
    try {
        const newMetric = await metricService.createMetric(req.body);
        return res.status(201).json(newMetric);
    } catch (error) {
        if (error.code === 'CONTROLLER_NOT_FOUND') {
            return sendNotFound(res, error.message);
        }
        // AUD-004 / [TEL-1] Недопустимое значение — 422 со списком полей.
        if (error.code === 'VALIDATION_ERROR') {
            return sendValidationError(res, error);
        }

        logger.error(`Error in createMetric: ${error.message}`);
        next(error);
    }
};

// [Q-23] Свести serial_number к существующему контроллеру ДО лимита по
// серийному номеру: бюджет заводится только у настоящего устройства, а
// неизвестный серийник получает 404 без бюджета. Невалидный в БД не идёт —
// его отвергнет контракт (422). Найденный контроллер receiveTelemetry передаёт
// в сервис, второго поиска нет.
const resolveTelemetryController = async (req, res, next) => {
    try {
        const body = req.body;
        if (body && typeof body === 'object' && isValidSerialNumber(body.serial_number)) {
            req.telemetryController = await Controller.findBySerialNumber(body.serial_number);
        }
        next();
    } catch (error) {
        next(error);
    }
};

// Получение телеметрии от контроллеров
const receiveTelemetry = async (req, res, next) => {
    try {
        // Тело — JSON-объект; поля проверяет контракт в processTelemetry
        // (до обращения к БД: эндпоинт публичный).
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return sendError(res, 400, 'Тело запроса телеметрии обязательно');
        }

        const result = await metricService.processTelemetry(
            body,
            'telemetryController' in req ? { controller: req.telemetryController } : {}
        );
        return res.status(201).json(result);
    } catch (error) {
        if (error.code === 'CONTROLLER_NOT_FOUND') {
            return sendNotFound(res, error.message);
        }
        // [TEL-1] Нарушение контракта (поле, тип, диапазон, метка времени) —
        // 422 со списком ВСЕХ полей в error.details.
        if (error.code === 'VALIDATION_ERROR') {
            return sendValidationError(res, error);
        }

        logger.error(`Error in receiveTelemetry: ${error.message}`);
        next(error);
    }
};

// Удалить метрику
const deleteMetric = async (req, res, next) => {
    try {
        const { id } = req.params;

        const result = await metricService.deleteMetric(id);

        if (!result) {
            return sendNotFound(res, 'Metric not found');
        }

        return res.status(200).json({
            message: 'Metric deleted successfully',
            deleted: result
        });
    } catch (error) {
        logger.error(`Error in deleteMetric: ${error.message}`);
        next(error);
    }
};

// Получить агрегированные метрики для контроллера
const getAggregatedMetrics = async (req, res, next) => {
    try {
        const { controllerId } = req.params;
        const { timeFrame = '1h' } = req.query;

        const aggregated = await metricService.getAggregatedMetrics(controllerId, timeFrame);
        return res.status(200).json(aggregated);
    } catch (error) {
        logger.error(`Error in getAggregatedMetrics: ${error.message}`);
        next(error);
    }
};

// Очистка старых метрик (admin-only, validated)
const cleanupOldMetrics = async (req, res, next) => {
    try {
        const daysRaw = parseInt(req.query.daysToKeep, 10);
        const daysToKeep = Number.isFinite(daysRaw) && daysRaw >= 7 ? daysRaw : 90;

        const result = await metricService.cleanupOldMetrics(daysToKeep);
        return res.status(200).json(result);
    } catch (error) {
        logger.error(`Error in cleanupOldMetrics: ${error.message}`);
        next(error);
    }
};

module.exports = {
    getAllMetrics,
    getMetricById,
    getLastMetricsForAllControllers,
    getMetricsByControllerId,
    createMetric,
    resolveTelemetryController,
    receiveTelemetry,
    deleteMetric,
    getAggregatedMetrics,
    cleanupOldMetrics
};