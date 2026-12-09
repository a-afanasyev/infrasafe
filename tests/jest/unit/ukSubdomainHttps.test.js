'use strict';

/**
 * [R-30] Панель УК на своём origin — uk.<домен> по HTTPS, этап 1.
 *
 * Все /uk*-локации вынесены в nginx-config/uk-locations.<slug>.conf и
 * подключаются в ДВА server-блока: основной vhost (старый адрес /uk/ работает
 * как раньше) и новый uk.<домен>. Новый vhost обязан отдавать ТОЛЬКО панель:
 * ни /api/ нашего приложения, ни карты, ни страниц админки, ни dist.
 *
 * Живое поведение (оба имени, /uk/, /api/, счёт строк заголовков) проверено
 * throwaway-nginx'ом; здесь — конструкция, которую легко потерять правкой.
 */

const fs = require('fs');
const path = require('path');

const { NGINX_DIR, readEdgeConfig, stripComments, tlsVhosts, topLevelLocations } = require('../helpers/nginxConfig');

const SITES = [
    { conf: 'nginx.production.conf', slug: 'infrasafe', host: 'infrasafe.uz', root: null },
    { conf: 'nginx.profk.conf', slug: 'profk', host: 'profk.uz', root: 'return 302 https://uk.profk.uz/uk/home;' },
];

const raw = (name) => fs.readFileSync(path.join(NGINX_DIR, name), 'utf8');
const vhost = (source, name) => tlsVhosts(source).find((v) => v.name === name);
const bare = (body) => {
    let out = body;
    for (const loc of topLevelLocations(body).reverse()) out = out.slice(0, loc.start) + out.slice(loc.end);
    return out;
};
const directive = (body, re) => re.test(bare(body));

describe.each(SITES)('[R-30] $conf', ({ conf, slug, host, root }) => {
    const ukHost = `uk.${host}`;
    const include = `include /etc/nginx/custom/uk-locations.${slug}.conf;`;
    const incFile = `uk-locations.${slug}.conf`;
    const rawMain = vhost(raw(conf), host);
    const rawUk = vhost(raw(conf), ukHost);
    const main = vhost(readEdgeConfig(conf), host);
    const uk = vhost(readEdgeConfig(conf), ukHost);

    describe('файл uk-locations', () => {
        const source = stripComments(raw(incFile));

        test('содержит только location-блоки, и все они — /uk*', () => {
            const locs = topLevelLocations(source);
            // bare() оставляет пустые `location … {}` — кроме них ничего быть не должно.
            expect(bare(source).replace(/location\s+[^{]+\{\}/g, '').trim()).toBe('');
            expect(locs.length).toBeGreaterThanOrEqual(7);
            for (const loc of locs) expect([loc.name, /^(\^~ |= )?\/uk/.test(loc.name)]).toEqual([loc.name, true]);
        });

        test('нет ни одного апстрима нашего приложения', () => {
            expect(source).not.toMatch(/\bapp:3000\b/);
        });
    });

    describe(`основной vhost ${host}`, () => {
        test('подключает uk-locations и сам /uk*-локаций не держит', () => {
            expect(rawMain.body).toContain(include);
            expect(topLevelLocations(rawMain.body).filter((l) => /\/uk/.test(l.name))).toEqual([]);
        });

        test('после подстановки — прежний набор /uk*-локаций', () => {
            const names = topLevelLocations(main.body).map((l) => l.name).filter((n) => /\/uk/.test(n));
            expect(names.sort()).toEqual(topLevelLocations(stripComments(raw(incFile))).map((l) => l.name).sort());
        });
    });

    describe(`vhost ${ukHost}`, () => {
        test('существует и слушает 443 так же, как основной (ssl, IPv6, http2)', () => {
            expect(rawUk).toBeDefined();
            for (const re of [/listen\s+443\s+ssl;/, /listen\s+\[::\]:443\s+ssl;/, /http2\s+on;/]) {
                expect([String(re), re.test(rawUk.body)]).toEqual([String(re), true]);
            }
            expect(/server_name\s+([^;]+);/.exec(rawUk.body)[1].trim()).toBe(ukHost);
        });

        test('тот же сертификат, что у основного vhost', () => {
            const certs = (b) => [...b.matchAll(/ssl_certificate(?:_key)?\s+([^;]+);/g)].map((m) => m[1]).sort();
            expect(certs(rawUk.body)).toEqual(certs(rawMain.body));
            expect(certs(rawUk.body)).toHaveLength(2);
        });

        test('421 на чужой Host — до любой location', () => {
            expect(rawUk.body).toContain(`if ($host != "${ukHost}") { return 421; }`);
        });

        test('HSTS и серверный набор заголовков безопасности, апстримные HSTS/XFO сняты', () => {
            expect(directive(rawUk.body, new RegExp(`include\\s+/etc/nginx/custom/security-headers\\.${slug}\\.conf;`))).toBe(true);
            expect(directive(rawUk.body, /add_header\s+Retry-After\s+\$edge_retry_after\s+always;/)).toBe(true);
            expect(directive(rawUk.body, /proxy_hide_header\s+Strict-Transport-Security;/)).toBe(true);
            expect(directive(rawUk.body, /proxy_hide_header\s+X-Frame-Options;/)).toBe(true);
        });

        test('свой resolver: переменные proxy_pass без него дают 502 при зелёном nginx -t', () => {
            expect(directive(rawUk.body, /resolver\s+127\.0\.0\.11\b/)).toBe(true);
        });

        test('подключает те же uk-locations', () => {
            expect(rawUk.body).toContain(include);
        });

        test('не отдаёт InfraSafe: нет app:3000, /api, /map, статики и root', () => {
            expect(uk.body).not.toMatch(/\bapp:3000\b/);
            const names = topLevelLocations(uk.body).map((l) => l.name);
            for (const n of names) {
                expect([n, /^(\^~ |= )?\/uk|^\/$|^= \/$|^= \/robots\.txt$|^@maintenance$/.test(n)]).toEqual([n, true]);
            }
            expect(directive(rawUk.body, /\broot\s/)).toBe(false);
        });

        // Панель на своём origin не должна попадать в поиск: на основном
        // домене это делал общий robots.txt (Disallow: /uk/), здесь — свой.
        test('robots.txt запрещает индексацию всего поддомена', () => {
            const robots = topLevelLocations(rawUk.body).find((l) => l.name === '= /robots.txt');
            expect(robots).toBeDefined();
            expect(robots.body).toMatch(/return 200 "User-agent: \*\\nDisallow: \/\\n";/);
            expect(robots.body).toMatch(/default_type text\/plain;/);
            expect(robots.body).not.toMatch(/add_header/);
        });

        test('всё вне /uk/ — 404 от edge', () => {
            const fallback = topLevelLocations(rawUk.body).find((l) => l.name === '/');
            expect(fallback.body.trim()).toBe('return 404;');
        });

        test(root ? 'корень — 302 на панель, как на основном домене' : 'корень — 404 (главная основного домена — не панель)', () => {
            const exact = topLevelLocations(rawUk.body).find((l) => l.name === '= /');
            if (root) expect(exact.body.trim()).toBe(root);
            else expect(exact).toBeUndefined();
        });
    });

    test(`порт 80: http://${ukHost}/ уходит 301 на https того же имени`, () => {
        const http = raw(conf).split(/\n\s*server\s*\{/).slice(1).find((b) => /listen 80;/.test(b) && /acme-challenge/.test(b));
        expect(/server_name\s+([^;]+);/.exec(http)[1].trim().split(/\s+/)).toContain(ukHost);
        expect(http).toMatch(/location \/ \{\s*return 301 https:\/\/\$host\$request_uri;/);
    });
});

describe('[R-30] profk: режим обслуживания гасит и uk.profk.uz', () => {
    // Панель и есть сайт profk (корень → /uk/home). Без гейта на новом vhost
    // «выключить сайт» оставил бы её живой по второму адресу.
    const uk = vhost(raw('nginx.profk.conf'), 'uk.profk.uz');

    test('гейт и обработчик 503 — как у основного vhost', () => {
        expect(uk.body).toContain('if (-f /srv/frontend-html/.maintenance) { set $maint 1; }');
        expect(uk.body).toMatch(/if \(\$maint_exempt\)\s+\{ set \$maint 0; \}/);
        expect(uk.body).toMatch(/error_page 503 @maintenance;/);
        expect(topLevelLocations(uk.body).map((l) => l.name)).toContain('@maintenance');
    });
});
