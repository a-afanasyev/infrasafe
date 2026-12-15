/**
 * Утилиты для безопасной работы с DOM и предотвращения XSS атак
 * Используется DOMPurify для санитизации HTML
 */

// Импорт DOMPurify (работает в браузере)
// DOMPurify будет доступен глобально через CDN или подключение script

/**
 * Безопасное отображение текста (замена innerHTML для простого текста)
 * @param {HTMLElement} element - DOM элемент
 * @param {string} text - Текст для отображения
 */
function setSecureText(element, text) {
    if (!element || text === null || text === undefined) {
        return;
    }
    element.textContent = String(text);
}

/**
 * Экранирование HTML символов для безопасного отображения
 * @param {string} text - Текст для экранирования
 * @returns {string} - Экранированный текст
 */
function escapeHTML(text) {
    if (text === null || text === undefined) return '';
    
    const div = document.createElement('div');
    setSecureText(div, text);
    // [S-PERIM-14] Сериализация текстового узла экранирует только & < >, а
    // результат вставляют и в значения атрибутов (`value="${…}"`).
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Безопасное создание popup контента с санитизацией всех пользовательских данных
 * Использует DOMPurify для санитизации HTML перед передачей в Leaflet popup
 * @param {string} html - HTML контент с пользовательскими данными
 * @returns {string} - Санитизированный HTML контент
 */
function sanitizePopupContent(html) {
    if (!html || html === null || html === undefined) return '';
    
    // Проверяем наличие DOMPurify
    if (typeof DOMPurify === 'undefined') {
        console.error('DOMPurify не загружен! Popup контент может быть небезопасным.');
        // Fallback: экранируем через textContent
        const div = document.createElement('div');
        div.textContent = String(html);
        return div.innerHTML;
    }
    
    // Расширенная конфигурация для popup контентов (разрешаем больше тегов и атрибутов)
    const popupConfig = {
        ALLOWED_TAGS: ['div', 'span', 'p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th', 'thead', 'tbody', 'h4', 'h5', 'img'],
        ALLOWED_ATTR: ['class', 'id', 'style', 'src', 'alt', 'colspan', 'width', 'height'],
        ALLOW_DATA_ATTR: false,
        ALLOW_UNKNOWN_PROTOCOLS: false
    };
    
    // [аудит УК №13, п. 10] `style` нужен шаблонам попапов (отступы, цвета
    // темы), но целиком он даёт CSS-инъекцию: наложение для кликджекинга,
    // подмену вида, утечку через url(). Хук пропускает только свойства из
    // POPUP_STYLE_RULES и ставится на время одного вызова — общий инстанс
    // DOMPurify остаётся нетронутым.
    DOMPurify.addHook('uponSanitizeAttribute', restrictPopupStyle);
    try {
        return DOMPurify.sanitize(String(html), popupConfig);
    } finally {
        DOMPurify.removeHook('uponSanitizeAttribute', restrictPopupStyle);
    }
}

// Без отрицательных значений и с потолком: margin: -999em или width: 999%
// закрывали бы карту и без position.
const POPUP_SIZE = /^(\d{1,3}px|\d{1,2}%|100%|0)$/;
const POPUP_LENGTHS = /^(\d{1,2}(\.\d+)?(px|em)?\s*){1,4}$/;
const COLOR_SRC = '(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\\(\\s*[\\d.,\\s%]+\\))';
const POPUP_COLOR = new RegExp(`^${COLOR_SRC}$`, 'i');

/** Свойство → допустимое значение. Чего здесь нет, то вырезается. */
const POPUP_STYLE_RULES = {
    margin: POPUP_LENGTHS, 'margin-top': POPUP_LENGTHS, 'margin-bottom': POPUP_LENGTHS,
    padding: POPUP_LENGTHS, 'padding-top': POPUP_LENGTHS, 'padding-bottom': POPUP_LENGTHS,
    color: POPUP_COLOR, 'background-color': POPUP_COLOR,
    'font-size': /^\d{1,2}(\.\d+)?(px|em|rem)$/,
    'font-weight': /^(normal|bold|[1-9]00)$/,
    'font-style': /^(normal|italic)$/,
    'text-align': /^(left|right|center)$/,
    width: POPUP_SIZE, 'min-width': POPUP_SIZE, 'max-width': POPUP_SIZE,
    display: /^(none|block|inline|inline-block|table-row)$/,
    'border-top': new RegExp(`^\\d{1,2}px (solid|dashed|dotted) ${COLOR_SRC}$`, 'i'),
};

/** Хук DOMPurify: оставляет в style только объявления из POPUP_STYLE_RULES. */
function restrictPopupStyle(_node, data) {
    if (data.attrName !== 'style') return;
    const kept = String(data.attrValue)
        .split(';')
        .map((decl) => {
            const idx = decl.indexOf(':');
            if (idx === -1) return null;
            const prop = decl.slice(0, idx).trim().toLowerCase();
            const value = decl.slice(idx + 1).trim();
            const rule = POPUP_STYLE_RULES[prop];
            return rule && rule.test(value) ? `${prop}: ${value}` : null;
        })
        .filter(Boolean);
    if (kept.length === 0) {
        data.keepAttr = false;
    } else {
        data.attrValue = kept.join('; ');
    }
}

/**
 * Безопасное форматирование числовых значений для popup
 * @param {number|string|null} value - Значение для форматирования
 * @param {string} suffix - Суффикс (например, "V", "Bar", "°C")
 * @param {string} defaultValue - Значение по умолчанию если значение null/undefined
 * @returns {string} - Экранированная строка
 */
function formatPopupValue(value, suffix = '', defaultValue = 'Нет данных') {
    if (value === null || value === undefined) {
        return escapeHTML(defaultValue);
    }
    const numValue = typeof value === 'string' ? parseFloat(value) : value;
    if (isNaN(numValue)) {
        return escapeHTML(defaultValue);
    }
    return escapeHTML(String(numValue) + suffix);
}

// [AUD-021 hygiene] validateToken / getValidToken removed — dead since the
// cookie-auth migration (AUD-033): the map/admin never read a localStorage
// 'admin_token' anymore. getValidToken had no callers; validateToken was used
// only by getValidToken.

// Экспорт функций для использования в других модулях
const DOMSecurity = {
    setSecureText,
    escapeHTML,
    sanitizePopupContent,
    formatPopupValue
};

if (typeof window !== 'undefined') {
    window.DOMSecurity = DOMSecurity;
}

// CommonJS export for unit testing under jsdom (browser path uses window.DOMSecurity).
if (typeof module !== 'undefined' && module.exports) {
    module.exports = DOMSecurity;
}



