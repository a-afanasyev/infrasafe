/**
 * [AR-10] Переиспользуемые описания полей для схемной валидации.
 *
 * Валидация тел admin-CRUD была только у 2 сущностей из ~15: координаты,
 * диаметры и напряжения принимались любыми и доезжали до БД как есть.
 *
 * Новую схемную библиотеку намеренно НЕ добавляли: `express-validator` уже в
 * зависимостях, уже подключён к маршрутам и после AR-4 отдаёт канонический
 * конверт с `error.details`. Вторая библиотека рядом с ней — это ровно те «две
 * параллельные реализации одного и того же», которые отчёт велит устранять.
 *
 * Здесь только общие ПОЛЯ, а не мини-фреймворк: сущности собираются из них
 * обычными массивами, как и прежние валидаторы в validators.js.
 *
 * Соглашение по необязательным полям: `.optional({ nullable: true })`. Формы
 * админки шлют только заполненные поля, а незаполненные приходят как `null` —
 * без этого включение валидации стало бы ломающим изменением для UI.
 */

const { body } = require('express-validator');

// Совпадает с проверкой в validators.js — импортируем оттуда, чтобы правило
// XSS жило в одном месте, а не в двух похожих.
const { isXSSFree } = require('./xssGuard');

// [S-INJ-4] isFloat/isInt/isIn/isISO8601 проверяют КАЖДЫЙ элемент массива:
// `latitude: [41.3]` проходил схему и падал 500-й в БД. Список отсекается до них.
const scalar = (chain) => chain.not().isArray().withMessage('ожидается одно значение, а не список').bail();

// [S-INJ-4] isXSSFree пропускает не-строки: `["<script>…"]` сохранялся как
// `{"<script>…"}`, объект — как "[object Object]". Тип проверяется первым.
const string = (chain, label) => chain.isString().withMessage(`Поле «${label}»: ожидается строка`).bail();

// [QA #369] Управляющие символы в тексте сохранялись: ESC/CR/U+2028 в имени
// уходили в журнал, CSV-выгрузки и терминал оператора, NUL давал 500 из БД.
// Однострочные поля не принимают ни одного (C0, DEL, C1, U+2028/2029).
// Многострочные (описание, примечания — textarea в админке) принимают
// перевод строки, возврат каретки и табуляцию: это обычная вёрстка текста,
// остальное в форму не набрать — только подставить.
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// eslint-disable-next-line no-control-regex
const MULTI_LINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;

const xssFree = (chain, label, { multiline = false } = {}) => chain.custom((value) => {
    if (typeof value === 'string' && (multiline ? MULTI_LINE_CONTROL : SINGLE_LINE_CONTROL).test(value)) {
        throw new Error(`Поле «${label}»: содержит управляющие символы`);
    }
    if (!isXSSFree(value)) throw new Error(`Поле «${label}»: содержит недопустимые символы`);
    return true;
});

/**
 * Обязательный текст без XSS-токенов.
 *
 * `.trim()` до `.notEmpty()` — иначе имя из одних пробелов считается
 * заполненным и доезжает до БД: в списке появляется строка без названия,
 * которую потом не найти поиском. Проверено в браузере на живом стенде.
 */
const requiredText = (field, label) => {
    const required = `Поле «${label}»: обязательно для заполнения`;
    const present = body(field).exists({ checkNull: true }).withMessage(required).bail();
    return [xssFree(string(present, label).trim().notEmpty().withMessage(required).bail(), label)];
};

/**
 * [S-INJ-4] То же для частичного обновления: поле можно не передавать, но
 * NOT NULL-колонку нельзя обнулить или сделать пустой.
 */
const optionalNonEmptyText = (field, label) => [
    xssFree(string(body(field).optional(), label)
        .trim().notEmpty().withMessage(`Поле «${label}»: не может быть пустым`).bail(), label),
];

/**
 * Необязательный текст без XSS-токенов.
 * `multiline` — для полей-textarea (описание, примечания): переводы строк и
 * табуляция в них допустимы.
 */
const optionalText = (field, label, { multiline = false } = {}) => [
    xssFree(string(body(field).optional({ nullable: true }), label), label, { multiline }),
];

/**
 * [N-01] Необязательный строковый ключ, задаваемый клиентом (у источников тепла и
 * воды `id varchar(50)`; не задан — модель сгенерирует UUID). Набор символов
 * ограничен URL-безопасными: админка подставляет id прямо в путь запроса
 * (`/api/heat-sources/${id}`), и `/` или `?` в id уводили бы запрос на чужой
 * маршрут. Под правило подходят и сиды ('HS-FARABI-01'), и UUID.
 */
// Ширина колонки `id varchar(50)` — единый источник для проверки пути
// (validators.js) и тела.
const STRING_ID_MAX_LENGTH = 50;
const STRING_KEY_RE = new RegExp(`^[A-Za-z0-9_-]{1,${STRING_ID_MAX_LENGTH}}$`);
const optionalStringKey = (field, label) => [
    body(field).optional()
        .custom((value) => {
            if (typeof value !== 'string' || !STRING_KEY_RE.test(value)) {
                throw new Error(`Поле «${label}»: от 1 до ${STRING_ID_MAX_LENGTH} символов — латиница, цифры, «-» и «_»`);
            }
            return true;
        }),
];

/**
 * Географические координаты. Диапазон проверяется явно: без него в БД
 * попадала любая пара чисел, а карта потом рисовала здание в океане.
 */
// `nullable: false` — для частичного обновления NOT NULL-координат: поле можно
// не передавать, но null отвергается.
const optionalCoordinates = ({ nullable = true } = {}) => [
    scalar(body('latitude').optional({ nullable }))
        .isFloat({ min: -90, max: 90 }).withMessage('Широта должна быть числом от -90 до 90'),
    scalar(body('longitude').optional({ nullable }))
        .isFloat({ min: -180, max: 180 }).withMessage('Долгота должна быть числом от -180 до 180'),
];

/** Пара координат начала и конца — для линейных объектов. */
const optionalEndpointCoordinates = () => [
    scalar(body('latitude_start').optional({ nullable: true }))
        .isFloat({ min: -90, max: 90 }).withMessage('Широта начала должна быть от -90 до 90'),
    scalar(body('longitude_start').optional({ nullable: true }))
        .isFloat({ min: -180, max: 180 }).withMessage('Долгота начала должна быть от -180 до 180'),
    scalar(body('latitude_end').optional({ nullable: true }))
        .isFloat({ min: -90, max: 90 }).withMessage('Широта конца должна быть от -90 до 90'),
    scalar(body('longitude_end').optional({ nullable: true }))
        .isFloat({ min: -180, max: 180 }).withMessage('Долгота конца должна быть от -180 до 180'),
];

/**
 * [QA #369] Геометрия линии (`main_path`, `branches` — jsonb). Без проверки
 * строка давала 500, а `[{lat:"x", lng:{}}]` сохранялся мусором и ломал
 * отрисовку карты. Точка — объект с lat/lng в диапазоне (число или числовая
 * строка, как у isFloat; прочие ключи вроде `order` из триггера допустимы).
 */
const MAX_PATH_POINTS = 1000;
const MAX_BRANCHES = 100;

const inRange = (v, min, max) => {
    if (typeof v !== 'number' && (typeof v !== 'string' || v.trim() === '')) return false;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max;
};

const isPath = (value) => Array.isArray(value) && value.length <= MAX_PATH_POINTS
    && value.every((p) => p !== null && typeof p === 'object' && !Array.isArray(p)
        && inRange(p.lat, -90, 90) && inRange(p.lng, -180, 180));

const optionalLineGeometry = () => [
    body('main_path').optional({ nullable: true })
        .custom((value) => {
            if (!isPath(value)) {
                throw new Error(`Поле «Трасса линии»: ожидается список точек {lat, lng} в допустимом диапазоне, не больше ${MAX_PATH_POINTS}`);
            }
            return true;
        }),
    body('branches').optional({ nullable: true })
        .custom((value) => {
            if (!Array.isArray(value) || value.length > MAX_BRANCHES || !value.every(isPath)) {
                throw new Error(`Поле «Ответвления»: ожидается список (не больше ${MAX_BRANCHES}) списков точек {lat, lng}`);
            }
            return true;
        }),
];

/**
 * Обязательные координаты — там, где колонки NOT NULL.
 *
 * Отдельно от `optionalCoordinates`, а не флагом: у источников воды и тепла
 * широта с долготой в схеме NOT NULL, и пропуск раньше давал 500 из БД вместо
 * 400 с указанием поля.
 */
const requiredCoordinates = () => [
    scalar(body('latitude')
        .exists({ checkNull: true }).withMessage('Широта обязательна').bail())
        .isFloat({ min: -90, max: 90 }).withMessage('Широта должна быть числом от -90 до 90'),
    scalar(body('longitude')
        .exists({ checkNull: true }).withMessage('Долгота обязательна').bail())
        .isFloat({ min: -180, max: 180 }).withMessage('Долгота должна быть числом от -180 до 180'),
];

/**
 * Обязательное строго положительное число.
 *
 * Строго больше нуля, а не «неотрицательное»: в `transformers` на `power_kva`
 * и `voltage_kv` стоят CHECK > 0, и ноль отвергала бы БД пятисоткой.
 */
const requiredPositiveNumber = (field, label) => [
    scalar(body(field)
        .exists({ checkNull: true }).withMessage(`Поле «${label}»: обязательно для заполнения`).bail())
        .isFloat({ gt: 0 }).withMessage(`Поле «${label}»: ожидается число больше нуля`),
];

/**
 * [N-63] Обязательная ссылка на запись — целое больше нуля. Существование
 * проверяет внешний ключ; модель переводит его отказ в 400.
 */
const requiredRefId = (field, label) => [
    scalar(body(field)
        .exists({ checkNull: true }).withMessage(`Поле «${label}»: обязательно для заполнения`).bail())
        .isInt({ gt: 0 }).withMessage(`Поле «${label}»: ожидается идентификатор записи`),
];

/**
 * [N-63] Ссылка, которую при частичном обновлении можно не передавать, но нельзя
 * снять: `null` для NOT NULL-колонки — это не «не менять», а ошибка.
 */
const optionalNonNullRefId = (field, label) => [
    scalar(body(field).optional())
        .isInt({ gt: 0 }).withMessage(`Поле «${label}»: ожидается идентификатор записи, снять связь нельзя`),
];

/** Необязательное строго положительное число (для частичного обновления). */
const optionalPositiveNumber = (field, label) => [
    scalar(body(field).optional())
        .isFloat({ gt: 0 }).withMessage(`Поле «${label}»: ожидается число больше нуля`),
];

/** Неотрицательное число — для физических величин, где минус бессмыслен. */
const optionalNonNegativeNumber = (field, label) => [
    scalar(body(field).optional({ nullable: true }))
        .isFloat({ min: 0 }).withMessage(`Поле «${label}»: допустимы только неотрицательные числа`),
];

/** Целое в диапазоне — для годов, количеств. */
const optionalIntInRange = (field, label, { min, max }) => [
    scalar(body(field).optional({ nullable: true }))
        .isInt({ min, max }).withMessage(`Поле «${label}»: ожидается целое число от ${min} до ${max}`),
];

/** Значение из закрытого списка. */
const optionalEnum = (field, label, allowed) => [
    scalar(body(field).optional({ nullable: true }))
        .isIn(allowed).withMessage(`Поле «${label}»: допустимые значения — ${allowed.join(', ')}`),
];

/** Дата в формате ISO. */
const optionalDate = (field, label) => [
    scalar(body(field).optional({ nullable: true }))
        .isISO8601().withMessage(`Поле «${label}»: ожидается дата в формате ISO`),
];

module.exports = {
    scalar,
    requiredText,
    optionalNonEmptyText,
    optionalText,
    optionalStringKey,
    STRING_ID_MAX_LENGTH,
    requiredCoordinates,
    requiredPositiveNumber,
    requiredRefId,
    optionalNonNullRefId,
    optionalPositiveNumber,
    optionalCoordinates,
    optionalEndpointCoordinates,
    optionalLineGeometry,
    optionalNonNegativeNumber,
    optionalIntInRange,
    optionalEnum,
    optionalDate,
};
