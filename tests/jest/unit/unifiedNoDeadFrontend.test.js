'use strict';

/**
 * [Q-32] Сервис `frontend` в docker-compose.unified.yml не обслуживал ни один
 * upstream периметра и не пересобирался деплоем — висел с замороженной
 * статикой. Удалены сервис, стадия Dockerfile.unified и корневой nginx.conf.
 * Заодно образ app: без curl/procps (healthcheck — busybox wget, как в
 * compose) и node как PID 1, чтобы SIGTERM доходил до процесса без npm.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '../../..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const unified = yaml.load(read('docker-compose.unified.yml'));
const dockerfile = read('Dockerfile.unified');

describe('[Q-32] мёртвый frontend-контейнер удалён', () => {
    test('в unified-compose нет сервиса frontend и зависимостей от него', () => {
        expect(unified.services.frontend).toBeUndefined();
        for (const svc of Object.values(unified.services)) {
            const deps = Array.isArray(svc.depends_on) ? svc.depends_on : Object.keys(svc.depends_on || {});
            expect(deps).not.toContain('frontend');
        }
    });

    test('в Dockerfile.unified нет стадии frontend, корневого nginx.conf нет', () => {
        expect(dockerfile).not.toMatch(/\bAS\s+frontend\b/i);
        expect(fs.existsSync(path.join(ROOT, 'nginx.conf'))).toBe(false);
    });

    test('ни один edge-конфиг не проксирует на frontend', () => {
        for (const f of ['nginx-config/nginx.production.conf', 'nginx-config/nginx.profk.conf']) {
            // [R-30] с подставленными uk-locations.<slug>.conf
            expect(require('../helpers/nginxConfig').inlineUkLocations(read(f))).not.toMatch(/proxy_pass\s+http:\/\/frontend\b|"frontend:\d+"/);
        }
    });
});

describe('[Q-32] образ app', () => {
    const appStage = dockerfile.slice(dockerfile.search(/\bAS\s+app\s*$/m));

    test('без curl и procps, healthcheck — busybox wget', () => {
        expect(appStage).not.toMatch(/apk add[^\n]*\b(curl|procps)\b/);
        expect(appStage).toMatch(/HEALTHCHECK[\s\S]*?CMD wget -qO- http:\/\/127\.0\.0\.1:3000\/health/);
    });

    test('PID 1 — node, не npm (SIGTERM доходит до процесса)', () => {
        expect(appStage).toMatch(/^CMD \["node", "src\/server\.js"\]$/m);
        // и это ровно то, что делает npm start
        expect(JSON.parse(read('package.json')).scripts.start).toBe('node src/server.js');
    });
});
