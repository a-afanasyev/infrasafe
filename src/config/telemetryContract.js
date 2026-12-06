'use strict';

/**
 * [TEL-1 / Q-23 / Q-07] Контракт телеметрии в коде — единственный источник
 * истины для POST /api/metrics/telemetry. Человеческое описание (типы, единицы,
 * ответы, заголовок подписи) — docs/architecture/telemetry-contract.md; при
 * правке здесь правится и он.
 *
 * Диапазоны ниже ловят МУСОР датчика или прошивки (1e300 В, влажность 500 %),
 * а не аварии: аварии — работа порогов в config/thresholds.js, и они лежат
 * глубоко внутри этих диапазонов. Поэтому диапазоны намеренно щедрые — значение
 * за ними физически не может быть показанием исправного датчика, и пропускать
 * его в алерты и заявки УК нельзя. Каждый диапазон обязан помещаться в тип
 * столбца `metrics`: numeric(6,2) → |x| ≤ 9999.99, numeric(5,2) → |x| ≤ 999.99.
 */

// Фазное напряжение сети 0,4 кВ (номинал 220–230 В, столбец numeric(6,2)).
// 0 — законное показание: фаза пропала. Обрыв нуля поднимает фазу до линейного
// 380–400 В; 450 — запас сверху. Больше на фазном входе счётчика 0,4 кВ
// оказаться не может.
const PHASE_VOLTAGE = Object.freeze({ type: 'number', unit: 'V', min: 0, max: 450 });

// Фазный ток фидера дома, действующее значение (не бывает отрицательным;
// numeric(6,2)). 5000 А — вторичная обмотка трансформатора 3,2 МВА на 0,4 кВ
// (≈ 4620 А): фидер дома не несёт больше, чем самый крупный трансформатор сети.
const PHASE_CURRENT = Object.freeze({ type: 'number', unit: 'A', min: 0, max: 5000 });

// Избыточное давление воды, бар (numeric(5,2)). Ниже −1 бар избыточного не
// бывает — это абсолютный вакуум. 25 бар — класс PN25, выше рабочего давления
// домовых сетей и датчиков (типично PN10–PN16).
const WATER_PRESSURE = Object.freeze({ type: 'number', unit: 'bar', min: -1, max: 25 });

// −55 °C — нижняя граница рабочего диапазона распространённых цифровых датчиков
// температуры (−55…+125 °C) и далеко ниже любой зимы Ташкента: ниже — не показание.
const SENSOR_MIN_TEMP = -55;

const TELEMETRY_RANGES = Object.freeze({
    electricity_ph1: PHASE_VOLTAGE,
    electricity_ph2: PHASE_VOLTAGE,
    electricity_ph3: PHASE_VOLTAGE,
    amperage_ph1: PHASE_CURRENT,
    amperage_ph2: PHASE_CURRENT,
    amperage_ph3: PHASE_CURRENT,
    cold_water_pressure: WATER_PRESSURE,
    hot_water_in_pressure: WATER_PRESSURE,
    hot_water_out_pressure: WATER_PRESSURE,
    // Холодная вода выше 100 °C — уже пар или датчик не на той трубе. Ниже нуля
    // законно: датчик на промерзающей трубе в неотапливаемом подвале.
    cold_water_temp: Object.freeze({ type: 'number', unit: '°C', min: SENSOR_MIN_TEMP, max: 100 }),
    // Подача теплосети под давлением доходит до ~150 °C; 200 — запас. Ниже нуля
    // законно: размороженная система зимой.
    hot_water_in_temp: Object.freeze({ type: 'number', unit: '°C', min: SENSOR_MIN_TEMP, max: 200 }),
    hot_water_out_temp: Object.freeze({ type: 'number', unit: '°C', min: SENSOR_MIN_TEMP, max: 200 }),
    // Воздух в подвале/техпомещении: верх — граница рабочего диапазона
    // цифровых датчиков (+125 °C); климат Ташкента и котельная в нём с запасом.
    air_temp: Object.freeze({ type: 'number', unit: '°C', min: SENSOR_MIN_TEMP, max: 125 }),
    // Относительная влажность — 0…100 % по определению.
    humidity: Object.freeze({ type: 'number', unit: '%', min: 0, max: 100 }),
    // Дискретный вход датчика протечки: только JSON true/false. 1/"1"/"true"
    // не принимаются — прошивка или мост приводят тип сами (TEL-1).
    leak_sensor: Object.freeze({ type: 'boolean' }),
});

// [Q-23] Серийный номер: латиница, цифры, `.`, `_`, `-`; длина — как у столбца
// controllers.serial_number (varchar(50)): длиннее контроллера не существует. Значение попадает в ключ лимитера, в текст 404 и в лог, поэтому
// проверяется ДО всего этого.
const SERIAL_NUMBER_MAX_LENGTH = 50;
const SERIAL_NUMBER_PATTERN = /^[A-Za-z0-9._-]+$/;

const isValidSerialNumber = (v) => typeof v === 'string'
    && v.length <= SERIAL_NUMBER_MAX_LENGTH
    && SERIAL_NUMBER_PATTERN.test(v);

// [Q-23] Метка времени: строго ISO-8601 с датой, временем и ЯВНЫМ поясом
// (Z или ±HH:MM). Без пояса Date.parse читает время как местное для процесса —
// одна и та же строка значила бы разное на разных серверах.
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

// [AUD-037] Окно приёма метки устройства относительно часов сервера.
const TIMESTAMP_MAX_FUTURE_SECONDS = 5 * 60;
const TIMESTAMP_MAX_PAST_SECONDS = 24 * 60 * 60;

// [Q-07] Допуск расхождения часов контроллера: сеть плюс очередь моста. Только
// для ВИДИМОСТИ (лог при пересечении, гейдж infrasafe_controllers_clock_skewed):
// проверки алертов запускает любой сэмпл, чья метка ещё внутри окна шлюзов
// (alertConstants.ALERT_RECENT_WINDOW_SECONDS), — запоздавшая авария остаётся
// аварией.
const LIVE_SKEW_TOLERANCE_SECONDS = 120;

// [Q-07] Окно оценки расхождения часов контроллера (controllers.clock_skew_seconds):
// наименьшее по модулю (received_at − timestamp) по сэмплам за это окно.
// Задержка доставки только ДОБАВЛЯЕТ к расхождению, поэтому досылаемая история
// оценку не завышает, пока идут живые сэмплы, а одиночная метка из будущего не
// закрепляет отрицательное значение.
const CLOCK_SKEW_WINDOW_SECONDS = 10 * 60;

module.exports = Object.freeze({
    TELEMETRY_RANGES,
    SERIAL_NUMBER_MAX_LENGTH,
    SERIAL_NUMBER_PATTERN,
    isValidSerialNumber,
    TIMESTAMP_PATTERN,
    TIMESTAMP_MAX_FUTURE_SECONDS,
    TIMESTAMP_MAX_PAST_SECONDS,
    LIVE_SKEW_TOLERANCE_SECONDS,
    CLOCK_SKEW_WINDOW_SECONDS,
});
