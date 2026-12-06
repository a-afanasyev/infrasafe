/**
 * @jest-environment jsdom
 *
 * [CO-4] Санитизация и — главное — её ЗАПАСНОЙ путь.
 *
 * `public/utils/domSecurity.js` — фронтовый рубеж против XSS, и он был покрыт на
 * 34%: проверены две чистые функции (`escapeHTML`, `formatPopupValue`), а всё,
 * что действительно трогает DOM, — нет. Порог покрытия при этом не
 * распространялся на `public/` вовсе, так что и сигнала об этом не было.
 *
 * Самое важное здесь — ветка «DOMPurify не загружен» (у sanitizePopupContent;
 * setSecureHTML без вызывающих удалён). Она сегодня fail-SAFE:
 * модуль кладёт текст, а не разметку. Но это решение НИЧЕМ не удерживалось:
 * замена `element.textContent` на `element.innerHTML` в запасном пути выглядит
 * как безобидное упрощение и открывает ровно ту дыру, ради которой модуль
 * написан. Теперь удерживается.
 *
 * DOMPurify берётся НЕ из npm (его там и нет), а из того самого файла, который
 * уезжает пользователям: `public/libs/dompurify/purify.min.js`. Так проверяются
 * ровно те байты, что отдаёт периметр, — подменённый или урезанный вендор-файл
 * тест заметит.
 */

const path = require('path');

const PURIFY = path.resolve(__dirname, '../../../../public/libs/dompurify/purify.min.js');
const DOMSecurity = require('../../../../public/utils/domSecurity');

const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';

/** Вендорный UMD отдаёт фабрику; инстанс привязывается к окну jsdom. */
function loadPurify() {
    const factory = require(PURIFY);
    global.DOMPurify = typeof factory === 'function' ? factory(window) : factory;
}

beforeEach(() => {
    document.body.innerHTML = '';
    delete global.DOMPurify;
});

describe('[CO-4] sanitizePopupContent', () => {
    test('с DOMPurify: таблицы и картинки живут, обработчики — нет', () => {
        loadPurify();
        const out = DOMSecurity.sanitizePopupContent(
            `<table><tr><td>220</td></tr></table><img src="a.png" alt="a">${XSS}`
        );
        expect(out).toMatch(/<table/i);
        expect(out).toMatch(/<img/i);
        expect(out).not.toMatch(/onerror/i);
        expect(out).not.toMatch(/<script/i);
    });

    test('без DOMPurify: на выходе экранированный текст, а не разметка', () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const out = DOMSecurity.sanitizePopupContent(XSS);
        expect(out).not.toMatch(/<img/i);
        expect(out).toMatch(/&lt;img/);
        spy.mockRestore();
    });

    test('пустой ввод — пустая строка, без обращения к DOMPurify', () => {
        expect(DOMSecurity.sanitizePopupContent('')).toBe('');
        expect(DOMSecurity.sanitizePopupContent(null)).toBe('');
    });
});

describe('[CO-4] setSecureText', () => {
    test('setSecureText кладёт строку, а не разметку', () => {
        const el = document.createElement('div');
        DOMSecurity.setSecureText(el, XSS);
        expect(el.querySelector('img')).toBeNull();
        expect(el.textContent).toBe(XSS);
    });

    test('setSecureText приводит к строке и не трогает элемент на null', () => {
        const el = document.createElement('div');
        DOMSecurity.setSecureText(el, 42);
        expect(el.textContent).toBe('42');
        DOMSecurity.setSecureText(el, null);
        expect(el.textContent).toBe('42');
    });
});
