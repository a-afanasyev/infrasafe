/**
 * [S-PERIM-15] Скрипты выкатки ходят на периметр по настоящему имени с
 * настоящим сертификатом — отключать проверку TLS (`curl -k`) им незачем.
 * С `-k` сверка «отдан тот же бандл» и проба /health приняли бы ответ
 * любого, кто встал между хостом и периметром.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../../..');
const FILES = [
    'update-production.sh',
    ...fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.sh')).map((f) => `scripts/${f}`),
];

const INSECURE = /\bcurl\b[^\n|;&]*\s(?:-[a-zA-Z]*k[a-zA-Z]*|--insecure)\b/;

test.each(FILES)('%s: curl без отключения проверки TLS', (file) => {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n')
        .filter((line) => !/^\s*#/.test(line));
    expect(lines.filter((line) => INSECURE.test(line))).toEqual([]);
});
