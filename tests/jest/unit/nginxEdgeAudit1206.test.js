'use strict';

/**
 * Периметр, правки обоих edge-конфигов.
 *
 *  N-04  SPA и API УК проксируются под нашим origin, и их Set-Cookie раньше
 *        проходил без фильтра: УК мог поставить куку с Path=/ или Path=/api
 *        и подложить её рядом с нашими access_token/refresh_token (cookie
 *        tossing). Каждая /uk/-location переписывает Path вне /uk/ в /uk/;
 *        за пределами /uk/ (наш /api/) переписывания быть не должно.
 *
 * Живое поведение (Path=/, без Path, Path=/api → /uk/) проверено throwaway-
 * nginx'ом с фейковым апстримом; здесь — только наличие конструкции.
 */

const fs = require('fs');
const path = require('path');

const { stripComments, tlsVhosts, topLevelLocations } = require('../helpers/nginxConfig');

const ROOT = path.resolve(__dirname, '../../../');
const CONFIGS = {
    infrasafe: 'nginx-config/nginx.production.conf',
    profk: 'nginx-config/nginx.profk.conf',
};

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const UK_COOKIE_PATH = /proxy_cookie_path\s+~\^\/\(\?!uk\/\)\s+\/uk\/;/;

describe.each(Object.entries(CONFIGS))('[аудит 06.12] %s', (slug, rel) => {
    const raw = read(rel);

    test('[N-04] каждая /uk/-location загоняет куки УК под Path=/uk/', () => {
        const locations = tlsVhosts(raw).flatMap((v) => topLevelLocations(v.body));
        const uk = locations.filter((l) => /^\^~\s+\/uk\//.test(l.name));
        expect(uk.length).toBeGreaterThanOrEqual(6);
        for (const loc of uk) expect([loc.name, UK_COOKIE_PATH.test(loc.body)]).toEqual([loc.name, true]);
        for (const loc of locations.filter((l) => !uk.includes(l))) {
            expect([loc.name, /proxy_cookie_path/.test(loc.body)]).toEqual([loc.name, false]);
        }
    });

    test('[N-04] на уровне server/http proxy_cookie_path нет — иначе задел бы наш /api/', () => {
        let bare = stripComments(raw);
        // Остаток после вырезания всех location-тел.
        for (const v of tlsVhosts(raw)) bare = bare.replace(v.body, '');
        expect(bare).not.toMatch(/proxy_cookie_path/);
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
