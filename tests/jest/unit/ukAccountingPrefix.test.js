'use strict';

// [SEC-22] Модуль УК «Учёт материалов» (запрос УК 10.12.2026): префикс
// /uk/api/v2/accounting/ в allowlist обеих площадок и загрузка накладных до
// 20 МБ — только на нём, а не на всём API УК. Старый склад /materials удалён.
const { readEdgeConfig } = require('../helpers/nginxConfig');

const SITES = ['nginx.production.conf', 'nginx.profk.conf'];

function block(conf, opener) {
    const start = conf.indexOf(opener);
    if (start < 0) return null;
    let depth = 0;
    for (let i = conf.indexOf('{', start); i < conf.length; i++) {
        if (conf[i] === '{') depth++;
        else if (conf[i] === '}' && --depth === 0) return conf.slice(start, i + 1);
    }
    return null;
}

describe.each(SITES)('[SEC-22] %s: учёт материалов', (file) => {
    const conf = readEdgeConfig(file);
    const map = block(conf, 'map $uri $uk_api_allowed');
    const api = block(conf, 'location ^~ /uk/api/ {');
    const nested = api && block(api, 'location ^~ /uk/api/v2/accounting/ {');

    test('префикс разрешён вместе с голым путём', () => {
        expect(map).toContain('"~^/uk/api/v2/accounting(/|$)"');
    });

    test('старый склад /materials убран', () => {
        expect(map).not.toMatch(/"~\^\/uk\/api\/v2\/materials/);
    });

    test('20 МБ — во вложенном location, родительский /uk/api/ без повышения', () => {
        expect(nested).not.toBeNull();
        expect(nested).toMatch(/client_max_body_size 20m;/);
        expect(api.replace(nested, '')).not.toMatch(/client_max_body_size/);
    });

    test('вложенный location проксирует туда же, что и родитель', () => {
        expect(nested).toMatch(/set \$uk_api_upstream "uk-management-api:8080";/);
        expect(nested).toMatch(/rewrite \^\/uk\/api\/\(\.\*\)\$ \/api\/\$1 break;/);
        expect(nested).toMatch(/proxy_pass\s+http:\/\/\$uk_api_upstream;/);
    });

    // proxy_set_header, proxy_cookie_*, limit_req наследуются, только пока на
    // уровне вложенного location нет ни одной директивы того же вида.
    test('ничего из наследуемого не переопределено', () => {
        expect(nested).not.toMatch(/proxy_set_header|proxy_cookie_|limit_req|add_header/);
    });
});
