'use strict';

/**
 * [N-56] Строка вторым аргументом логгера не раскладывается посимвольно.
 *
 * `logger.error('Unexpected error on idle database client:', err.message)` —
 * форма, привычная по console.log, — в winston уходила так: `splat()` не
 * находил в сообщении плейсхолдера и сливал «лишний» аргумент в метаданные
 * через Object.assign, а строка при этом разворачивается по индексам. В логе
 * прода 27.09 стояло {"0":"t","1":"e","2":"r",…}, и сам текст ошибки из записи
 * пропадал. Таких вызовов в src — два десятка, плюс формы, которые поиском не
 * найти, поэтому правка в формате логгера, а не по местам.
 *
 * Логгер настоящий, со всей цепочкой форматов; перехватывается только
 * транспорт — поток вывода держит сам jest.
 */

const Transport = require('winston-transport');
const logger = require('../../../src/utils/logger');

class Capture extends Transport {
    constructor() {
        super({ level: 'debug' });
        this.entries = [];
    }

    log(info, callback) {
        this.entries.push(info);
        callback();
    }
}

let capture;
beforeEach(() => {
    capture = new Capture();
    logger.add(capture);
});
afterEach(() => logger.remove(capture));

const last = () => capture.entries[capture.entries.length - 1];
const indexKeys = (info) => Object.keys(info).filter((k) => /^\d+$/.test(k));

describe('[N-56] примитивы после сообщения', () => {
    test('строка дописывается к сообщению, а не разворачивается по индексам', () => {
        logger.error('Unexpected error on idle database client:', 'terminating connection');

        expect(last().message).toBe('Unexpected error on idle database client: terminating connection');
        expect(indexKeys(last())).toEqual([]);
    });

    test('числа и несколько аргументов тоже', () => {
        logger.warn('попыток:', 3, 'из', 5);
        expect(last().message).toBe('попыток: 3 из 5');
    });

    test('объект по-прежнему уходит в метаданные', () => {
        logger.error('сбой:', { code: 'E42' });
        expect(last().message).toBe('сбой:');
        expect(last().code).toBe('E42');
    });

    test('смешанный вызов: строка — в текст, объект — в метаданные', () => {
        logger.error('сбой:', 'detail', { code: 'E43' });
        expect(last().message).toBe('сбой: detail');
        expect(last().code).toBe('E43');
        expect(indexKeys(last())).toEqual([]);
    });

    test('настоящий формат-плейсхолдер работает как раньше', () => {
        logger.info('здание %s: %d метрик', 'A-1', 7);
        expect(last().message).toBe('здание A-1: 7 метрик');
    });

    test('%c и %% — тоже формат splat, аргументы не дописываются вторично', () => {
        logger.info('загрузка 50%% %s', 'готово');
        expect(last().message).toBe('загрузка 50% готово');
    });

    test('секрет в метаданных по-прежнему вычищается', () => {
        logger.error('вход:', { password: 'hunter2' });
        expect(JSON.stringify(last())).not.toContain('hunter2');
    });
});

// [S-INJ-3] Перевод строки из клиентского значения не должен рисовать в логе
// вторую запись. Фильтр стоит после splat(), поэтому ловит и `%s`-аргументы.
describe('[S-INJ-3] перевод строки в сообщении', () => {
    test('в самом сообщении', () => {
        logger.warn('login=x\n2026-01-01 00:00:00 error: FORGED');
        expect(last().message).not.toMatch(/[\r\n]/);
        expect(last().message).toBe('login=x 2026-01-01 00:00:00 error: FORGED');
    });

    test('в %s-аргументе splat', () => {
        logger.warn('auth %s', 'user\nFORGED');
        expect(last().message).toBe('auth user FORGED');
    });

    test('в примитивном аргументе без плейсхолдера', () => {
        logger.warn('sort:', 'x\r\nFORGED');
        expect(last().message).toBe('sort: x FORGED');
    });

    test('значения в метаданных не трогаем — их экранирует json()', () => {
        logger.warn('ok', { detail: 'a\nb' });
        expect(last().detail).toBe('a\nb');
    });
});

// [Q-24] Кроме CR/LF консольный формат портят и остальные управляющие символы:
// ESC-последовательности перекрашивают и стирают вывод терминала, U+2028/2029
// часть просмотрщиков рисует как перевод строки. Табуляция тоже заменяется:
// строку она не подделывает, но в однострочном сообщении ей незачем быть, а
// единое правило «никаких управляющих» проще проверить.
describe('[Q-24] управляющие символы и длина сообщения', () => {
    test.each([
        ['ESC', 'a\u001b[2Jb'],
        ['NUL', 'a\u0000b'],
        ['BEL', 'a\u0007b'],
        ['DEL', 'a\u007fb'],
        ['C1 CSI', 'a\u009b2Jb'],
        ['U+2028', 'a\u2028b'],
        ['U+2029', 'a\u2029b'],
        ['TAB', 'a\tb'],
    ])('%s заменяется пробелом', (_label, value) => {
        logger.warn('v=%s', value);
        // eslint-disable-next-line no-control-regex
        expect(last().message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
        expect(last().message.startsWith('v=a ')).toBe(true);
    });

    test('кириллица и обычная пунктуация не трогаются', () => {
        logger.warn('Здание «Восток-1»: 42 — ок');
        expect(last().message).toBe('Здание «Восток-1»: 42 — ок');
    });

    test('сообщение длиннее 4096 символов обрезается с пометкой', () => {
        logger.warn('x'.repeat(10000));
        expect(last().message.startsWith('x'.repeat(4096))).toBe(true);
        expect(last().message).toMatch(/…\[обрезано 5904 симв\.\]$/);
    });

    test('сообщение ровно в 4096 символов не трогается', () => {
        logger.warn('y'.repeat(4096));
        expect(last().message).toBe('y'.repeat(4096));
    });
});
