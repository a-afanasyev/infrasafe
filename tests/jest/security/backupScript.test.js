/**
 * SEC-16 — backup-database.sh must not carry hardcoded DB credentials.
 *
 * backup-database.sh is git-tracked. It previously hardcoded
 * DB_USER="postgres" / DB_PASSWORD="postgres", which (a) leaks a credential
 * into the repo and (b) is simply wrong for prod (the role is infrasafe_app).
 * These are content assertions (the file is bash, not JS-executable here),
 * matching the existing xss-protection.test.js precedent.
 */

const fs = require('fs');
const path = require('path');

describe('SEC-16 — backup-database.sh credential hygiene', () => {
    const scriptPath = path.join(__dirname, '../../../backup-database.sh');
    const content = fs.readFileSync(scriptPath, 'utf8');

    test('script exists', () => {
        expect(fs.existsSync(scriptPath)).toBe(true);
    });

    test('does not hardcode postgres credentials', () => {
        expect(content).not.toMatch(/DB_PASSWORD="postgres"/);
        expect(content).not.toMatch(/DB_USER="postgres"/);
    });

    // [Q-30] Скрипту креды не нужны вовсе: дамп идёт суперпользователем
    // контейнера по его локальному сокету (database/backup-cron.sh). Прежде он
    // исполнял .env.prod как shell (`set -a; . ./.env.prod`), а значения там —
    // секреты со спецсимволами: подстановка в значении выполнилась бы.
    test('[Q-30] env-файл не исполняется как shell', () => {
        const code = content.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
        expect(code).not.toMatch(/(^|;)\s*(set -a|\.|source)\s/m);
        expect(code).toMatch(/s\/\^DB_NAME=\/\/p/);
    });

    test('[Q-30] пароль базы скрипт не читает и никуда не передаёт', () => {
        const code = content.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
        expect(code).not.toMatch(/DB_PASSWORD/);
        expect(code).not.toMatch(/PGPASSWORD/);
    });

    test('[A-21] пароль не попадает в argv и не печатается', () => {
        // Скрипт сам pg_dump больше не зовёт, но если однажды вернётся —
        // пароль не должен уехать в командную строку или в echo.
        expect(content).not.toMatch(/--password[= ]/);
        expect(content).not.toMatch(/echo[^\n]*\$\{?(PG)?PASSWORD/);
    });
});
