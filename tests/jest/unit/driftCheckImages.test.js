'use strict';

/**
 * [аудит 05.11.2026, H-1] Сторож дрейфа образов.
 *
 * Compose-бамп postgres/redis (PR 11.10) месяц не менял ничего на проде:
 * update-production.sh пересоздаёт только app. Теперь compose-drift-check.sh
 * сравнивает образ запущенного контейнера с объявленным (Check C), а деплой
 * зовёт его после health-wait и предупреждает. Тест — статический: скрипты
 * исполняются только на хосте с docker, здесь проверяем, что конструкции на
 * месте и не выпилены рефакторингом.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../../..');
const drift = fs.readFileSync(path.join(ROOT, 'scripts/compose-drift-check.sh'), 'utf8');
const deploy = fs.readFileSync(path.join(ROOT, 'update-production.sh'), 'utf8');

describe('[H-1] compose-drift-check.sh — Check C', () => {
    test('сравнивает immutable ID запущенного контейнера с ID объявленного образа', () => {
        expect(drift).toMatch(/Check C: image drift/);
        expect(drift).toMatch(/docker inspect "\$cname" --format '\{\{\.Image\}\}'/);
        expect(drift).toMatch(/docker image inspect "\$image" --format '\{\{\.Id\}\}'/);
        expect(drift).toMatch(/IMAGE DRIFT running=/);
    });

    test('отсутствие объявленного образа на хосте — тоже дрейф', () => {
        expect(drift).toMatch(/is not present on this host/);
    });

    test('контейнер → сервис строго по compose-label, не по имени', () => {
        expect(drift).toMatch(/--filter "label=com\.docker\.compose\.service=\$svc"/);
    });

    test('поддерживает несколько compose-файлов (profk = unified + overlay)', () => {
        expect(drift).toMatch(/COMPOSE_FILES=/);
        expect(drift).toMatch(/docker compose "\$\{COMPOSE_F\[@\]\}" config --format json/);
    });
});

describe('[H-1] update-production.sh — Step 5b', () => {
    test('зовёт drift-check после health-wait и только предупреждает', () => {
        const i5 = deploy.indexOf('Step 5: app health-wait');
        const i5b = deploy.indexOf('Step 5b: compose drift check');
        const i6 = deploy.indexOf('Step 6: publish frontend dist');
        expect(i5).toBeGreaterThan(-1);
        expect(i5b).toBeGreaterThan(i5);
        expect(i6).toBeGreaterThan(i5b);
        const block = deploy.slice(i5b, i6);
        expect(block).toMatch(/COMPOSE_FILES="\$\{COMPOSE_FILES\[\*\]\}" bash scripts\/compose-drift-check\.sh/);
        expect(block).toMatch(/warn "⚠ compose drift detected/);
        expect(block).not.toMatch(/exit 1/);
    });
});

describe('[Q-13] compose-drift-check.sh — Check D (config drift)', () => {
    test('сравнивает config --hash с меткой config-hash запущенного контейнера', () => {
        expect(drift).toMatch(/Check D: config drift/);
        expect(drift).toMatch(/docker compose "\$\{COMPOSE_F\[@\]\}" config --hash '\*'/);
        expect(drift).toMatch(/com\.docker\.compose\.config-hash/);
        expect(drift).toMatch(/CONFIG DRIFT/);
    });

    test('дрейф конфигурации входит в общий результат (exit 1 → Step 5b предупреждает)', () => {
        const d = drift.slice(drift.indexOf('Check D: config drift'));
        expect(d).toMatch(/d_drift=1/);
        expect(d).toMatch(/\n\s*drift=1/);
    });

    // [N-02] database.sql удалён, а запущенный postgres его монтирует: до
    // пересоздания контейнер работает, следующий старт падает («not a
    // directory»), dockerd создаёт на месте файла каталог. Воспроизведено вживую.
    test('исчезнувший источник bind-mount запущенного контейнера — дрейф', () => {
        const d = drift.slice(drift.indexOf('Check D: config drift'));
        expect(d).toMatch(/\{\{if eq \.Type "bind"\}\}\{\{println \.Source\}\}/);
        expect(d).toMatch(/classify_bind_source "\$src"/);
        expect(d).toMatch(/BIND SOURCE MISSING[\s\S]*?d_drift=1/);
    });

    // Сертификаты под /etc/letsencrypt (700 root) пользователь деплоя не видит:
    // [ ! -e ] там ложь не о файле, а о доступе. «Нет доступа» — не тревога.
    describe('classify_bind_source', () => {
        const { execFileSync } = require('child_process');
        const fs = require('fs');
        const os = require('os');
        const pathMod = require('path');
        const fn = drift.match(/^classify_bind_source\(\) \{[\s\S]*?^\}/m);
        const classify = (p) => execFileSync('bash', ['-c', `${fn[0]}\nclassify_bind_source "$1"`, '_', p]).toString().trim();
        let dir;

        beforeAll(() => {
            dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'drift-bind-'));
            fs.writeFileSync(pathMod.join(dir, 'present'), '');
            fs.mkdirSync(pathMod.join(dir, 'closed'));
            fs.writeFileSync(pathMod.join(dir, 'closed', 'cert.pem'), '');
            fs.chmodSync(pathMod.join(dir, 'closed'), 0o000);
        });
        afterAll(() => {
            fs.chmodSync(pathMod.join(dir, 'closed'), 0o700);
            fs.rmSync(dir, { recursive: true, force: true });
        });

        test('функция определена в скрипте', () => {
            expect(fn).not.toBeNull();
        });
        test('существующий источник — ok', () => {
            expect(classify(pathMod.join(dir, 'present'))).toBe('ok');
        });
        test('исчезнувший источник в доступном каталоге — missing', () => {
            expect(classify(pathMod.join(dir, 'gone.sql'))).toBe('missing');
        });
        const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
        (asRoot ? test.skip : test)('источник в закрытом каталоге — unknown, не missing', () => {
            expect(classify(pathMod.join(dir, 'closed', 'cert.pem'))).toBe('unknown');
        });
    });
});

describe('[Q-31] поставка', () => {
    test('публично разрешены только 80 и 443 (WireGuard снят)', () => {
        expect(drift).toMatch(/ALLOWED_PUBLIC_PORTS="\$\{ALLOWED_PUBLIC_PORTS:-80 443\}"/);
    });

    test('guard «изменение раннера + pending-миграции» покрывает и оркестратор с помощниками', () => {
        const at = deploy.indexOf('runner change +');
        const guard = deploy.slice(deploy.lastIndexOf('if [ -n "$(git diff --name-only HEAD "$TARGET"', at), at);
        for (const f of ['scripts/migrate.sh', 'scripts/lib/', 'update-production.sh', 'scripts/rebuild-frontend.sh', 'scripts/compose-drift-check.sh']) {
            expect(guard).toContain(f);
        }
    });

    test('gitleaks: JWT-подобные строки исключены только в tests/', () => {
        const gl = fs.readFileSync(path.join(ROOT, '.gitleaks.toml'), 'utf8');
        const globalPart = gl.slice(0, gl.indexOf('[[rules]]'));
        expect(globalPart).not.toMatch(/ey\[A-Za-z0-9_-\]/);
        const rules = gl.slice(gl.indexOf('[[rules]]'));
        for (const id of ['jwt', 'generic-api-key']) {
            const block = rules.slice(rules.indexOf(`id = "${id}"`));
            expect(block).toMatch(/condition = "AND"/);
            expect(block).toMatch(/paths = \['''\^tests\/'''\]/);
        }
    });
});
