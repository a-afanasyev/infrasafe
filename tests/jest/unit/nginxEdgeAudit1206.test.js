'use strict';

/**
 * Периметр, правки обоих edge-конфигов.
 *
 *  N-04  SPA и API УК проксируются под нашим origin, и их Set-Cookie раньше
 *        проходил без фильтра: УК мог поставить куку с Path=/ или Path=/api
 *        (или Domain= родительского домена) и подложить её рядом с нашими
 *        access_token/refresh_token (cookie tossing).
 *
 *  Какие location проверяются — определяется не по имени, а по апстриму:
 *  любая location, чей proxy_pass ведёт НЕ в наш `app`, — сторонний код.
 *  Ей обязателен `proxy_cookie_domain ~.* $host;`, а если она живёт в одном
 *  vhost'е с нашим /api/ — ещё и `proxy_cookie_path ~^/(?!uk/) /uk/;`.
 *  Новая location к стороннему апстриму без этих директив уронит тест,
 *  как бы её ни назвали.
 *
 * Живое поведение (Path=/, без Path, Path=/api → /uk/; Domain родителя,
 * с точкой, чужой → имя vhost'а) проверено throwaway-nginx'ом с фейковым
 * апстримом; здесь — наличие конструкции.
 */

const fs = require('fs');
const path = require('path');

const { stripComments, tlsVhosts, topLevelLocations, inlineUkLocations } = require('../helpers/nginxConfig');

const ROOT = path.resolve(__dirname, '../../../');
const CONFIGS = {
    infrasafe: 'nginx-config/nginx.production.conf',
    profk: 'nginx-config/nginx.profk.conf',
};

// [R-30] /uk*-локации подставлены из uk-locations.<slug>.conf — как их видит nginx.
const read = (rel) => inlineUkLocations(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const UK_COOKIE_PATH = /proxy_cookie_path\s+~\^\/\(\?!uk\/\)\s+\/uk\/;/;
const UK_COOKIE_DOMAIN = /proxy_cookie_domain\s+~\.\*\s+\$host;/;
const OUR_UPSTREAMS = new Set(['app']);

/** Хосты апстримов location'а: `proxy_pass http://host…` или через `set $var "host:port"`. */
function upstreamHosts(body) {
    const vars = Object.fromEntries([...body.matchAll(/set\s+\$(\w+)\s+"([^":]+)(?::\d+)?"\s*;/g)].map((m) => [m[1], m[2]]));
    return [...body.matchAll(/proxy_pass\s+https?:\/\/(\$?[\w.-]+)/g)].map((m) => (
        m[1].startsWith('$') ? (vars[m[1].slice(1)] || `<не разрешено:${m[1]}>`) : m[1]
    ));
}

describe.each(Object.entries(CONFIGS))('[аудит 06.12] %s', (slug, rel) => {
    const raw = read(rel);
    const vhosts = tlsVhosts(raw).map((v) => {
        const locations = topLevelLocations(v.body).map((l) => ({ ...l, hosts: upstreamHosts(l.body) }));
        return { ...v, locations, sharesOriginWithApi: locations.some((l) => l.hosts.some((h) => OUR_UPSTREAMS.has(h))) };
    });
    const foreign = vhosts.flatMap((v) => v.locations
        .filter((l) => l.hosts.some((h) => !OUR_UPSTREAMS.has(h)))
        .map((l) => ({ ...l, vhost: v })));

    test('[N-04] каждая location к стороннему апстриму переписывает Domain, под нашим origin — и Path', () => {
        // Сторож сторожа: апстримы разрешились, и сторонних location не меньше шести /uk/.
        foreign.forEach((l) => l.hosts.forEach((h) => expect(h).not.toMatch(/не разрешено/)));
        expect(foreign.filter((l) => l.vhost.sharesOriginWithApi).length).toBeGreaterThanOrEqual(6);
        for (const loc of foreign) {
            expect([loc.name, UK_COOKIE_DOMAIN.test(loc.body)]).toEqual([loc.name, true]);
            if (loc.vhost.sharesOriginWithApi) {
                expect([loc.name, UK_COOKIE_PATH.test(loc.body)]).toEqual([loc.name, true]);
            }
        }
    });

    test('[N-04] наши location (app) и уровни server/http куки не переписывают', () => {
        for (const v of vhosts) {
            for (const loc of v.locations.filter((l) => !foreign.some((f) => f.body === l.body))) {
                expect([loc.name, /proxy_cookie_(path|domain)/.test(loc.body)]).toEqual([loc.name, false]);
            }
            // server-уровень: тело vhost'а без тел location'ов
            let bare = v.body;
            for (const loc of v.locations.slice().reverse()) bare = bare.slice(0, loc.start) + bare.slice(loc.end);
            expect([v.name, /proxy_cookie_(path|domain)/.test(bare)]).toEqual([v.name, false]);
        }
        let httpLevel = stripComments(raw);
        for (const v of tlsVhosts(raw)) httpLevel = httpLevel.replace(v.body, '');
        expect(httpLevel).not.toMatch(/proxy_cookie_(path|domain)/);
    });

    test('[Q-27] старое имя infrasafe.aisolutions.uz не доверено ни в CSP, ни в CORS', () => {
        const src = stripComments(raw) + stripComments(read(`nginx-config/security-headers.${slug}.conf`));
        for (const csp of src.match(/Content-Security-Policy\s+"[^"]*"/g) || []) {
            expect(csp).not.toMatch(/aisolutions/);
        }
        const cors = src.match(/map\s+\$http_origin\s+\$cors_origin\s*\{([^}]*)\}/);
        expect(cors).not.toBeNull();
        expect(cors[1]).not.toMatch(/aisolutions/);
    });
});
