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

// [аудит УК №13, п. 10] style в попапах разрешён только списком безопасных
// свойств: оформление наших шаблонов живёт, наложение для кликджекинга — нет.
describe('[аудит УК №13] style в попапах', () => {
    const styleOf = (html, selector = 'p, div') => {
        const div = document.createElement('div');
        div.innerHTML = DOMSecurity.sanitizePopupContent(html);
        const el = div.querySelector(selector);
        return el ? el.getAttribute('style') : null;
    };

    beforeEach(loadPurify);

    test('оформление наших шаблонов сохраняется', () => {
        expect(styleOf('<p style="margin: 5px 0; color: #2d3748;">x</p>'))
            .toBe('margin: 5px 0; color: #2d3748');
        expect(styleOf('<table><tr><td style="font-size: 11px; font-weight: 600; color: rgb(26, 84, 144);">x</td></tr></table>', 'td'))
            .toBe('font-size: 11px; font-weight: 600; color: rgb(26, 84, 144)');
        expect(styleOf('<div style="min-width: 280px;">x</div>')).toBe('min-width: 280px');
        // попап ЛЭП (map-layers-control.js)
        expect(styleOf('<div style="margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(0,0,0,0.1);">x</div>'))
            .toBe('margin-top: 10px; padding-top: 10px; border-top: 1px solid rgba(0,0,0,0.1)');
        expect(styleOf('<p style="margin: 0 0 10px 0; color: #1a202c;">x</p>')).toBe('margin: 0 0 10px 0; color: #1a202c');
        expect(styleOf('<table><tr style="display: none;"><td>x</td></tr></table>', 'tr')).toBe('display: none');
    });

    test('позиционирование и наложение вырезаются, безопасные соседи остаются', () => {
        expect(styleOf('<div style="position: fixed; top: 0; left: 0; z-index: 9999; width: 100%; color: red;">x</div>'))
            .toBe('width: 100%; color: red');
        expect(styleOf('<div style="transform: scale(50); opacity: 0;">x</div>')).toBeNull();
    });

    test('значения с url(), expression и экранированием отбрасываются', () => {
        expect(styleOf('<div style="background: url(https://evil.example/x.png); color: red;">x</div>')).toBe('color: red');
        expect(styleOf('<div style="color: expression(alert(1));">x</div>')).toBeNull();
        expect(styleOf('<div style="color: \\72 ed;">x</div>')).toBeNull();
    });

    test('размеры ограничены: попап не растягивается на весь экран', () => {
        expect(styleOf('<div style="width: 99999px; height: 50px; min-width: 250px;">x</div>')).toBe('min-width: 250px');
        expect(styleOf('<div style="width: 999%; margin: -999em; color: red;">x</div>')).toBe('color: red');
        expect(styleOf('<div style="width: 100%;">x</div>')).toBe('width: 100%');
    });

    test('хук снимается: обычный DOMPurify.sanitize после вызова style не трогает', () => {
        DOMSecurity.sanitizePopupContent('<p style="position: fixed">x</p>');
        expect(global.DOMPurify.sanitize('<p style="position: fixed">x</p>')).toMatch(/position: fixed/);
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
