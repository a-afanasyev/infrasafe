#!/usr/bin/env node
/**
 * [S-AUTH-6] Выдать (перевыдать) одноразовый ключ подключения 2FA.
 *
 * Без ключа `/auth/setup-2fa` и `/auth/confirm-2fa` отказывают: иначе тот, кто
 * первым предъявил пароль администратора без 2FA, привязывал бы свой
 * аутентификатор раньше владельца. Ключ выдают create-admin (новому админу) и
 * reset-2fa (после сброса); этот CLI — когда ключ истёк (24 ч) или потерян.
 * Прежний ключ при выдаче заменяется. Аккаунту с включённой 2FA ключ не
 * выдаётся — сначала reset-2fa.
 *
 *   docker compose -f docker-compose.unified.yml exec app \
 *     node src/cli/issue-2fa-enrollment.js <username>
 *
 * Ключ печатается в stdout один раз; в базе лежит только его SHA-256.
 */

const db = require('../config/database');
const totpService = require('../services/totpService');

/** @returns {Promise<{token:string, user:object, expiresAt:Date}|null>} */
async function issueEnrollment(username) {
    await db.init();
    try {
        return await totpService.issueEnrollmentToken(username);
    } finally {
        await db.close();
    }
}

/** Текст для оператора; общий с reset-2fa. */
function formatEnrollment(issued) {
    return `Ключ подключения 2FA для ${issued.user.username} (одноразовый, действует до ` +
        `${new Date(issued.expiresAt).toISOString()}):\n  ${issued.token}\n` +
        'Передайте его владельцу учётной записи: он вводит ключ на шаге настройки 2FA после входа по паролю.\n';
}

async function main() {
    const [username] = process.argv.slice(2);
    if (!username) {
        process.stderr.write('Usage: node src/cli/issue-2fa-enrollment.js <username>\n');
        process.exit(2);
        return;
    }
    try {
        const issued = await issueEnrollment(username);
        if (!issued) {
            process.stderr.write(
                `issue-2fa-enrollment: "${username}" не найден или 2FA уже включена ` +
                '(сброс — node src/cli/reset-2fa.js). Ничего не изменено.\n'
            );
            process.exit(1);
            return;
        }
        process.stdout.write(formatEnrollment(issued));
        process.exit(0);
    } catch (err) {
        process.stderr.write(`issue-2fa-enrollment failed: ${err.message}\n`);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = { issueEnrollment, formatEnrollment };
