'use strict';

// [S-AUTH-6, QA #371] stdout CLI — только результат: логгер уходит в stderr,
// dotenv молчит. Иначе `issue-2fa-enrollment … > key.txt` уносил лог вместе с ключом.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

test('после cliStdio логгер пишет в stderr, stdout пуст; dotenv молчит', () => {
    const script = `
        require('./src/cli/cliStdio');
        require('dotenv').config({ path: ${JSON.stringify(path.join(ROOT, 'package.json'))} });
        const logger = require('./src/utils/logger');
        logger.info('служебная строка');
        logger.error('ошибка');
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        env: { ...process.env, LOG_CONSOLE_ONLY: 'true', LOG_LEVEL: 'info' },
        encoding: 'utf8'
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('служебная строка');
    expect(r.stderr).toContain('ошибка');
    expect(r.stderr).not.toMatch(/inject/);
});

test.each(['create-admin', 'reset-2fa', 'issue-2fa-enrollment', 'uk-synthetic'])(
    'src/cli/%s.js подключает cliStdio первым require', (name) => {
        const src = fs.readFileSync(path.join(ROOT, 'src/cli', `${name}.js`), 'utf8');
        expect(src.match(/require\(['"][^'"]+['"]\)/)[0]).toBe("require('./cliStdio')");
    });
