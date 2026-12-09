'use strict';

// [R-30] Панель УК переезжает на uk.<домен>. Первый шаг — выпуск сертификата:
// certbot проходит http-01 через блок порта 80, а незнакомое имя хоста edge
// закрывает (default_server → 444). Имя должно стоять в server_name этого блока.
const fs = require('fs');
const path = require('path');

const read = (f) => fs.readFileSync(path.join(__dirname, '../../../nginx-config', f), 'utf8');

function port80ServerNames(conf) {
    const blocks = conf.split(/\n\s*server\s*\{/).slice(1);
    const http = blocks.find((b) => /listen 80;/.test(b) && /acme-challenge/.test(b));
    return http.match(/server_name ([^;]+);/)[1].trim().split(/\s+/);
}

describe('[R-30] uk.<домен> проходит ACME на порту 80', () => {
    test.each([
        ['nginx.production.conf', 'uk.infrasafe.uz'],
        ['nginx.profk.conf', 'uk.profk.uz'],
    ])('%s: %s в server_name блока с acme-challenge', (file, host) => {
        expect(port80ServerNames(read(file))).toContain(host);
    });
});
