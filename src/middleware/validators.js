const { body, param, query } = require('express-validator');
const { sendError } = require('../utils/apiResponse');
const { metricsQuery } = require('../config/thresholds');
// [AR-4] Канонический ответ на ошибку валидации живёт отдельным модулем —
// он общий с entityValidators.js, и держать его здесь значило замкнуть цикл.
const { handleValidationErrors } = require('./validationResultHandler');
// [AR-10] Схемы остальных сущностей живут в entityValidators.js и
// реэкспортируются отсюда: точка подключения у маршрутов остаётся одна.
const entityValidators = require('./entityValidators');

const {
    scalar, requiredText, optionalNonEmptyText, optionalText, requiredCoordinates, optionalCoordinates,
} = require('./validatorFields');

// Валидация для создания здания.
// [S-INJ-4] Текст — строго строкой: `notEmpty` пропускал `["x"]` и объекты.
const validateBuildingCreate = [
    ...requiredText('name', 'Название здания'),
    ...requiredText('address', 'Адрес'),
    ...requiredText('town', 'Город'),
    ...requiredCoordinates(),
    ...optionalText('management_company', 'Управляющая компания'),
    ...optionalText('region', 'Район'),
    handleValidationErrors
];

// [N-36] PUT шёл через схему СОЗДАНИЯ: name/address/town и координаты были
// обязательны, и частичное обновление (A-06: поля-связи, координаты из
// редактора карты) получало 400. Те же правила, но каждое поле необязательно;
// NOT NULL-колонки нельзя обнулить.
const validateBuildingUpdate = [
    ...optionalNonEmptyText('name', 'Название здания'),
    ...optionalNonEmptyText('address', 'Адрес'),
    ...optionalNonEmptyText('town', 'Город'),
    ...optionalCoordinates({ nullable: false }),
    ...optionalText('management_company', 'Управляющая компания'),
    ...optionalText('region', 'Район'),
    handleValidationErrors
];

// Валидация для создания/обновления контроллера (Controller.update — полная
// замена, поэтому PUT проверяется той же схемой).
// [S-INJ-4] Тип проверяется до isXSSFree: тот пропускает не-строки.
const validateControllerCreate = [
    ...requiredText('serial_number', 'Серийный номер'),
    ...optionalText('vendor', 'Производитель'),
    ...optionalText('model', 'Модель'),
    scalar(body('building_id')).isInt().withMessage('ID здания должен быть целым числом'),
    scalar(body('status')).isIn(['online', 'offline', 'maintenance'])
        .withMessage('Статус должен быть одним из: online, offline, maintenance'),
    handleValidationErrors
];

const { isXSSFree } = require('./xssGuard');

// [AUD-031] validateMetricCreate removed — it was never mounted (POST /metrics
// validates in metricService, not via this chain). Dead since introduction.

// [R2-16] Generalized integer path-param validator factory. A non-integer path
// param otherwise reaches pg as-is → 22P02 → 500 instead of a clean 400. Use for
// ANY numeric route param — validateIdParam below only matches the literal `:id`,
// so routes with `:alertId` / `:transformerId` need validateIntParam('alertId').
// [S-INJ-5] max — предел int4: /buildings/99999999999 раньше доходил до pg и
// давал 22003 → 500.
const PG_INT4_MAX = 2147483647;
const validateIntParam = (name = 'id') => [
    param(name).isInt({ min: 1, max: PG_INT4_MAX }).withMessage(`Параметр ${name} должен быть целым числом`),
    handleValidationErrors
];

// [C-3 / S-INJ-5, аудит 05.11.2026] Общая проверка `ids` для batch-маршрутов
// админки. У buildings/controllers/metrics она была inline в контроллерах, у
// transformers/lines/water-lines — не было: `['x']` → ANY($1::int[]) → 22P02 → 500.
const BATCH_IDS_MAX = 1000;
const validateBatchIds = [
    body('ids')
        .isArray({ min: 1, max: BATCH_IDS_MAX })
        .withMessage(`ids: непустой массив не длиннее ${BATCH_IDS_MAX}`),
    // [S-INJ-4, ревью #369] scalar: isInt проверяет элементы вложенного массива,
    // и `[[1, …, 1500]]` проходил мимо потолка BATCH_IDS_MAX.
    scalar(body('ids.*'))
        .isInt({ min: 1, max: PG_INT4_MAX })
        .withMessage('ids: только положительные целые'),
    handleValidationErrors
];

// Валидация ID параметра (`:id`). Kept as a named export for existing call sites.
const validateIdParam = validateIntParam('id');

// [N-01] Для таблиц со СТРОКОВЫМ ключом (`heat_sources`, `cold_water_sources`:
// `varchar(50)`, сиды 'HS-FARABI-01', новые записи — randomUUID()). R2-16 навесил
// на них validateIntParam, и админка получила 400 на любой источник. Здесь
// проверяется только длина колонки: запрос параметризован, так что строковое
// значение до Postgres доходит безопасно и 500 не даёт, а более строгий набор
// символов мог бы запереть уже существующие записи — id можно было задать
// в теле POST без ограничений до этой правки.
const { STRING_ID_MAX_LENGTH } = require('./validatorFields');
const validateStringIdParam = (name = 'id') => [
    param(name)
        .isLength({ min: 1, max: STRING_ID_MAX_LENGTH })
        .withMessage(`Параметр ${name} должен быть строкой длиной от 1 до ${STRING_ID_MAX_LENGTH} символов`)
        .bail()
        // NUL Postgres в тексте не хранит — такой id не может существовать, а
        // запрос с ним отвечал 500 (22021) вместо 400.
        .not().contains('\u0000')
        .withMessage(`Параметр ${name} содержит недопустимый символ`),
    handleValidationErrors
];

// [S-INJ-2, аудит 05.11.2026] Контракт диапазона для выборки метрик контроллера.
// До этого startDate/endDate из query шли в SQL и в ключ кэша как есть, а без
// дат отдавалась ВСЯ история. Теперь:
//   обе даты      → start ≤ end и end − start ≤ rangeMaxDays, иначе 400;
//   только start  → end = min(start + rangeMaxDays, now);
//   только end    → start = end − rangeMaxDays;
//   ни одной      → последние rangeDefaultHours часов.
// Канонические ISO-границы кладутся в req.metricsRange — контроллеры берут их
// оттуда, а не из req.query. timeFrame — только из закрытого списка.
const DAY_MS = 24 * 60 * 60 * 1000;
const normalizeMetricsRange = (req, res, next) => {
    const maxMs = metricsQuery.rangeMaxDays * DAY_MS;
    const now = Date.now();
    const startIn = req.query.startDate ? Date.parse(req.query.startDate) : null;
    const endIn = req.query.endDate ? Date.parse(req.query.endDate) : null;
    // [Q-19] isISO8601 пропускает формы, которых Date.parse не знает
    // (`2026-W10`, `2026-123`): NaN дальше ронял toISOString() → 500.
    if (Number.isNaN(startIn) || Number.isNaN(endIn)) {
        return sendError(res, 400, 'startDate/endDate must be calendar dates in ISO 8601');
    }

    let start;
    let end;
    if (startIn !== null && endIn !== null) {
        if (startIn > endIn) {
            return sendError(res, 400, 'startDate must not be later than endDate');
        }
        if (endIn - startIn > maxMs) {
            return sendError(res, 400, `Date range must not exceed ${metricsQuery.rangeMaxDays} days`);
        }
        start = startIn;
        end = endIn;
    } else if (startIn !== null) {
        start = startIn;
        end = Math.min(startIn + maxMs, now);
        if (end < start) end = start;
    } else if (endIn !== null) {
        end = endIn;
        start = endIn - maxMs;
    } else {
        end = now;
        start = now - metricsQuery.rangeDefaultHours * 60 * 60 * 1000;
    }
    req.metricsRange = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    next();
};

const validateMetricsRange = [
    // [Q-19] isString — повторённый параметр приходит массивом; strict
    // отвергает несуществующие даты (`2026-02-30`).
    query('startDate').optional().isString().bail().isISO8601({ strict: true }).withMessage('startDate must be ISO 8601'),
    query('endDate').optional().isString().bail().isISO8601({ strict: true }).withMessage('endDate must be ISO 8601'),
    query('timeFrame').optional().isIn([...metricsQuery.timeFrames])
        .withMessage(`timeFrame must be one of ${metricsQuery.timeFrames.join(', ')}`),
    handleValidationErrors,
    normalizeMetricsRange
];

module.exports = {
    validateBuildingCreate,
    validateBuildingUpdate,
    validateControllerCreate,
    validateIdParam,
    validateIntParam,
    validateStringIdParam,
    validateMetricsRange,
    validateBatchIds,
    STRING_ID_MAX_LENGTH,
    handleValidationErrors,
    isXSSFree,
    ...entityValidators
};
