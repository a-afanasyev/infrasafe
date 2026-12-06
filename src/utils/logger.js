const winston = require('winston');
const path = require('path');
require('winston-daily-rotate-file');
const { redactLogInfo } = require('./logRedaction');
const envFlags = require('./envFlags');
const { buildConsoleFormat } = require('./loggerConsoleFormat');

// [M-17] Вычищаем секреты из метаданных ПЕРЕД сериализацией. Ставится после
// errors({stack:true}) — стек к этому моменту уже развёрнут — и перед json().
const redactFormat = winston.format((info) => redactLogInfo(info));

// [N-56] `logger.error('текст:', err.message)` — форма из console.log. splat()
// без плейсхолдера сливает лишний аргумент в метаданные через Object.assign,
// и строка разворачивается по индексам: {"0":"t","1":"e",…}, а текст ошибки
// из записи пропадает. Таких вызовов в src два десятка, поэтому правка здесь:
// примитивы дописываются к сообщению, объекты по-прежнему идут в метаданные.
// Сообщение с настоящим плейсхолдером (%s, %d…) не трогаем — это работа splat.
const SPLAT = Symbol.for('splat');
// Тот же набор, что у logform/splat.js (%s %c %d %j %i %f %o %O и %%): иначе
// сообщение с плейсхолдером, которого мы не знаем, ушло бы мимо splat.
const FORMAT_TOKEN = /%[scdjifoO%]/;
const isPrimitive = (v) => v === null || (typeof v !== 'object' && typeof v !== 'function');

const primitiveArgsToMessage = winston.format((info) => {
    const args = info[SPLAT];
    if (!Array.isArray(args) || args.length === 0) return info;
    if (typeof info.message === 'string' && FORMAT_TOKEN.test(info.message)) return info;

    const primitives = args.filter(isPrimitive);
    if (primitives.length === 0) return info;

    info.message = [info.message, ...primitives.map(String)].join(' ');
    info[SPLAT] = args.filter((a) => !isPrimitive(a));
    return info;
});

// [S-INJ-3] Перевод строки в сообщении — подделка записей лога. Консольный
// транспорт печатает строку как есть, и `\n` внутри значения, пришедшего от
// клиента (логин при блокировке, `?sort=`, тексты ошибок pg с эхом ввода),
// рисовал в `docker logs` вторую, фальшивую строку. Стоит ПОСЛЕ splat(): именно
// splat подставляет `%s`-аргументы, и фильтр раньше него обходился
// `logger.warn('auth %s', 'x\nFORGED')`.
//
// [Q-24] Заменяются ВСЕ управляющие символы, а не только CR/LF: ESC и C1-CSI
// дают терминалу команды (перекраска, стирание экрана), U+2028/2029 часть
// просмотрщиков рисует как перевод строки. Табуляция заменяется тоже: подделать
// запись она не может, но в однострочном сообщении ей незачем быть, а одно
// правило «никаких управляющих» проще проверить, чем список исключений.
// Длина сообщения ограничена: значение от клиента не должно раздувать запись.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;
const MAX_MESSAGE_LENGTH = 4096;
const stripLineBreaks = winston.format((info) => {
    if (typeof info.message !== 'string') return info;
    let message = info.message.replace(CONTROL_CHARS, ' ');
    if (message.length > MAX_MESSAGE_LENGTH) {
        const cut = message.length - MAX_MESSAGE_LENGTH;
        message = `${message.slice(0, MAX_MESSAGE_LENGTH)}…[обрезано ${cut} симв.]`;
    }
    info.message = message;
    return info;
});

// Определение форматов логирования
const formats = winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    primitiveArgsToMessage(),
    winston.format.splat(),
    stripLineBreaks(),
    redactFormat(),
    winston.format.json()
);

const logsDir = path.join(__dirname, '../../logs');

// [R2-37] 12-factor: the container's stdout is already captured by docker's
// json-log (and can be shipped to an aggregator). The two DailyRotateFile
// transports below are then redundant double-storage inside a named volume. Set
// LOG_CONSOLE_ONLY=true (or 1) to emit to stdout only. Default (unset/anything
// else) keeps the console + 2 rotating files, so existing single-host prod
// behaviour is unchanged.
// [A-18] Через общий парсер булевых флагов — здесь был шестой самодельный.
const consoleOnly = envFlags.isEnabled('LOG_CONSOLE_ONLY');

// Запись в консоль
const transports = [
    // [A-19] Формат живёт в отдельном модуле и проверяется напрямую — см.
    // loggerConsoleFormat.js. Прежде транспорт печатал только
    // `timestamp level: message`, и при LOG_CONSOLE_ONLY=true метаданные
    // исчезали совсем: файловых транспортов в этом режиме нет.
    new winston.transports.Console({ format: buildConsoleFormat(consoleOnly) })
];

if (!consoleOnly) {
    transports.push(
        // Запись всех логов в файл с ротацией
        new winston.transports.DailyRotateFile({
            filename: path.join(logsDir, 'combined-%DATE%.log'),
            datePattern: 'YYYY-MM-DD',
            maxSize: '20m',
            maxFiles: '14d'
        }),
        // Запись только ошибок в отдельный файл с ротацией
        new winston.transports.DailyRotateFile({
            filename: path.join(logsDir, 'error-%DATE%.log'),
            datePattern: 'YYYY-MM-DD',
            level: 'error',
            maxSize: '20m',
            maxFiles: '14d'
        })
    );
}

// Создание логгера
const logger = winston.createLogger({
    level: process.env.LOG_LEVEL || 'info',
    format: formats,
    defaultMeta: { service: 'infrasafe-api' },
    transports
});

module.exports = logger;
