#!/usr/bin/env node
/**
 * [S-AUTH-6] Выдать (перевыдать) одноразовый ключ подключения 2FA.
 *
 * Без ключа `/auth/setup-2fa` и `/auth/confirm-2fa` отказывают: иначе тот, кто
 * первым предъявил пароль администратора без 2FA, привязывал бы свой
 * аутентификатор раньше владельца. Ключ выдают create-admin (новому админу) и
 * reset-2fa (после сброса); этот CLI — когда ключ истёк (24 ч) или потерян.
 * Прежний ключ при выдаче заменяется, начатая настройка (отложенный секрет)
 * сбрасывается, блокировки входа снимаются — выдача заодно и разблокировка. Аккаунту с включённой 2FA ключ не
 * выдаётся — сначала reset-2fa.
 *
 *   docker compose -f docker-compose.unified.yml exec app \
 *     node src/cli/issue-2fa-enrollment.js <username>
 *
 * Ключ печатается в stdout один раз; в базе лежит только его SHA-256.
 */

require('./cliStdio'); // [S-AUTH-6] первым: stdout — только ключ
const db = require('../config/database');
const User = require('../models/User');
const totpService = require('../services/totpService');
const authService = require('../services/authService');

/**
 * Выдать ключ и снять блокировки: выдача оператором — она же разблокировка.
 * Отложенный секрет начатой настройки снимается (его мог получить посторонний),
 * `users.account_locked_until`, счётчик промахов 2FA и счётчики ключа со всех
 * источников — тоже. Без собственного init/close: зовёт и reset-2fa.
 * @returns {Promise<{token:string, user:object, expiresAt:Date}|null>}
 */
async function issueAndUnlock(username) {
    const issued = await totpService.issueEnrollmentToken(username);
    if (issued) issued.cleared = await authService.clearEnrollmentLocks(issued.user.user_id);
    return issued;
}

/**
 * @returns {Promise<{issued:object|null, reason?:'not-found'|'2fa-enabled'}>}
 *          reason — почему ключ не выдан (сравнение по username, как в выдаче)
 */
async function issueEnrollment(username) {
    await db.init();
    try {
        const issued = await issueAndUnlock(username);
        if (issued) return { issued };
        const existing = await User.findByLogin(username);
        const enabled = existing && existing.username === username && existing.totp_enabled;
        return { issued: null, reason: enabled ? '2fa-enabled' : 'not-found' };
    } finally {
        await db.close();
    }
}

/** Текст для оператора; общий с reset-2fa. */
function formatEnrollment(issued) {
    const lock = issued.user.was_locked_until
        ? `Блокировка входа снята (действовала до ${new Date(issued.user.was_locked_until).toISOString()}).\n`
        : 'Учётная запись не была заблокирована.\n';
    const { twoFaCounter = 0, enrollmentSources = 0 } = issued.cleared || {};
    const counters = (twoFaCounter ? 'Счётчик промахов 2FA учётной записи снят.\n' : 'Промахов 2FA на учётной записи не было.\n') +
        (enrollmentSources ? `Сняты счётчики промахов ключа с источников: ${enrollmentSources}.\n`
            : 'Промахов ключа подключения ни с одного источника не было.\n');
    return `Ключ подключения 2FA для ${issued.user.username} (одноразовый, действует до ` +
        `${new Date(issued.expiresAt).toISOString()}):\n  ${issued.token}\n` +
        lock + counters +
        'Начатая ранее настройка 2FA сброшена. Передайте ключ владельцу учётной записи: ' +
        'он вводит его на шаге настройки 2FA после входа по паролю.\n';
}

async function main() {
    const [username] = process.argv.slice(2);
    if (!username) {
        process.stderr.write('Usage: node src/cli/issue-2fa-enrollment.js <username>\n');
        process.exit(2);
        return;
    }
    try {
        const { issued, reason } = await issueEnrollment(username);
        if (!issued) {
            process.stderr.write(reason === '2fa-enabled'
                ? `issue-2fa-enrollment: у "${username}" 2FA уже включена — ключ не нужен. ` +
                  `Потерян аутентификатор — сначала node src/cli/reset-2fa.js ${username} (он выдаст ключ сам). Ничего не изменено.\n`
                : `issue-2fa-enrollment: пользователь "${username}" не найден (ищется по логину, не e-mail). Ничего не изменено.\n`);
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

module.exports = { issueEnrollment, issueAndUnlock, formatEnrollment };
