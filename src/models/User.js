'use strict';

/**
 * [AR-3(а)] Единственное место, где живёт SQL по таблице `users`.
 *
 * До этого запросы к `users` были разбросаны по authService (9 мест),
 * totpService (8) и CLI создания администратора (4) — модели у таблицы не
 * было вовсе. Симптом уже материализовался: `totpService` держал собственный
 * хелпер `invalidateUserCache` и обязан был звать его после КАЖДОГО UPDATE,
 * иначе логин до пяти минут читал устаревший `totp_enabled` из кэша
 * authService. То есть корректность зависела от того, вспомнит ли автор
 * следующего UPDATE про чужой кэш.
 *
 * Здесь инвалидация — не обязанность вызывающего, а часть операции записи:
 * любой метод, меняющий строку пользователя, сбрасывает кэш сам. Забыть
 * нельзя, потому что забывать больше нечего.
 *
 * Проекции сохранены ровно те, что были на местах вызова:
 *   - `AUTH_PROJECTION` — без `password_hash`, для решений об аутентификации;
 *   - `findByLogin` возвращает строку целиком, включая хеш: он нужен для
 *     сверки пароля при входе;
 *   - хеш пароля отдаётся только точечными методами и никогда не кэшируется.
 *
 * Намеренное исключение: два UPDATE по `users` в `models/AccountLockout.js`
 * остаются там. Они — часть одного CTE-запроса вместе с изменением
 * `account_lockout`; вынести их сюда значит разбить атомарный запрос на два
 * и получить окно, в котором счётчик попыток и зеркальная колонка
 * расходятся. Исключение зафиксировано в тесте-стороже.
 */

const db = require('../config/database');
const logger = require('../utils/logger');
const cacheService = require('../services/cacheService');
const { createError } = require('../utils/helpers');

// Совпадает с ключом, которым пользуется authService (`${cachePrefix}:user:`).
// Держим строку здесь: раз инвалидация переехала в модель, то и знание о
// форме ключа должно жить рядом с ней.
const CACHE_KEY = (userId) => `auth:user:${userId}`;

// Проекция для решений об аутентификации. Без `password_hash` — он не должен
// попадать ни в кэш, ни в ответ.
// [M-6] `sessions_revoked_at` обязан быть здесь: без него cutoff-проверка не
// увидит отзыв и он останется записью в БД, ни на что не влияющей.
const AUTH_PROJECTION = `user_id, username, email, role, is_active,
    account_locked_until, created_at, updated_at, password_changed_at,
    sessions_revoked_at`;

/**
 * Сбросить кэш строки пользователя.
 *
 * Best-effort: промах кэша хуже, чем шум в логе, но упасть здесь нельзя —
 * запись в БД уже состоялась, и исключение отсюда превратило бы успешную
 * операцию в ошибку для клиента.
 */
async function invalidateCache(userId) {
    if (userId == null) return;
    try {
        await cacheService.invalidate(CACHE_KEY(userId));
    } catch (err) {
        logger.error(`User: не удалось сбросить кэш ${CACHE_KEY(userId)}: ${err.message}`);
    }
}

// --- Чтение ---------------------------------------------------------------

/**
 * Строка пользователя без хеша пароля — для проверок аутентификации.
 *
 * Хеш отсекается ДВАЖДЫ: его нет в списке колонок и он снимается с результата.
 * Второе не избыточность: этот объект уходит в кэш и в ответ, и гарантия
 * «хеш отсюда не выйдет» не должна зависеть от того, не добавит ли кто-нибудь
 * когда-нибудь звёздочку в проекцию.
 */
async function findAuthProjection(userId) {
    const { rows } = await db.query(
        `SELECT ${AUTH_PROJECTION} FROM users WHERE user_id = $1`,
        [userId]
    );
    if (!rows.length) return null;
    // eslint-disable-next-line no-unused-vars
    const { password_hash, ...user } = rows[0];
    return user;
}

/**
 * Поиск по логину или почте — вход. Возвращает строку ЦЕЛИКОМ, включая
 * `password_hash`: он нужен для сверки пароля и потому не кэшируется.
 */
async function findByLogin(login, email = null) {
    const useSeparateEmail = email && email !== login;
    const { rows } = useSeparateEmail
        ? await db.query('SELECT * FROM users WHERE username = $1 OR email = $2', [login, email])
        : await db.query('SELECT * FROM users WHERE username = $1 OR email = $1', [login]);
    return rows[0] || null;
}

/** Хеш пароля только для активного пользователя — вторичные проверки (SEC-105). */
async function getActivePasswordHash(userId) {
    const { rows } = await db.query(
        'SELECT password_hash FROM users WHERE user_id = $1 AND is_active = true',
        [userId]
    );
    return rows[0]?.password_hash ?? null;
}

/** Состояние 2FA. `withRecoveryCodes` — только там, где коды действительно нужны. */
async function getTotpState(userId, { withRecoveryCodes = false } = {}) {
    const columns = withRecoveryCodes
        ? 'totp_secret, totp_enabled, recovery_codes'
        : 'totp_secret, totp_enabled';
    const { rows } = await db.query(`SELECT ${columns} FROM users WHERE user_id = $1`, [userId]);
    return rows[0] || null;
}

/** Роль пользователя. */
async function getRole(userId) {
    const { rows } = await db.query('SELECT role FROM users WHERE user_id = $1', [userId]);
    return rows.length ? rows[0].role : null;
}

// --- Запись (каждый метод сам сбрасывает кэш) ------------------------------

/** Создать пользователя. Возвращает строку без хеша пароля. */
async function create({ username, email, passwordHash, role }) {
    const { rows } = await db.query(
        `INSERT INTO users (username, email, password_hash, role, created_at, is_active)
         VALUES ($1, $2, $3, $4, NOW(), true)
         RETURNING user_id, username, email, role, created_at, is_active`,
        [username, email, passwordHash, role]
    );
    return rows[0];
}

/** Сменить пароль. `password_changed_at` двигается вместе с ним — на нём
 *  держится отсечение токенов, выпущенных до смены (Phase 13). */
async function updatePassword(userId, passwordHash) {
    await db.query(
        'UPDATE users SET password_hash = $1, password_changed_at = NOW() WHERE user_id = $2',
        [passwordHash, userId]
    );
    await invalidateCache(userId);
}

/**
 * [M-6] Отозвать все сессии пользователя: выставить рубеж, раньше которого
 * любой выданный токен считается протухшим (миграция 043).
 *
 * Не трогает `password_changed_at` — это разные события, и склеивать их
 * нельзя: отметку смены пароля показывают в аудите и на ней держится отдельная
 * проверка 2FA-temp-token'ов.
 *
 * Сброс кэша здесь обязателен, а не гигиеничен: решения об аутентификации
 * читают строку через `getUserForAuth` мимо кэша, но остальные вызывающие
 * видели бы старое значение до пяти минут.
 */
async function revokeSessions(userId) {
    await db.query(
        'UPDATE users SET sessions_revoked_at = NOW() WHERE user_id = $1',
        [userId]
    );
    await invalidateCache(userId);
}

/** Отметить успешный вход. */
async function updateLastLogin(userId) {
    await db.query('UPDATE users SET last_login = NOW() WHERE user_id = $1', [userId]);
    await invalidateCache(userId);
}

/** Записать секрет 2FA и коды восстановления (этап настройки, до подтверждения). */
/**
 * [A-01] Записать секрет 2FA. Условие `totp_enabled = false` — часть ЗАПРОСА,
 * а не проверка вызывающего: сервис читает состояние и пишет двумя шагами, и
 * между ними существует окно, в котором 2FA успевает включиться. Раньше UPDATE
 * шёл без условия и `totp_enabled` не трогал, поэтому запись поверх включённой
 * 2FA выглядела успешной — на этом и держался обход второго фактора.
 *
 * Отказ явный (409), а не тихий no-op: молчаливое «ничего не записали» выше по
 * стеку неотличимо от успеха.
 */
async function setTotpSecret(userId, encryptedSecret, recoveryCodes) {
    const { rowCount } = await db.query(
        `UPDATE users SET totp_secret = $1, recovery_codes = $2
         WHERE user_id = $3 AND totp_enabled = false`,
        [encryptedSecret, recoveryCodes, userId]
    );
    if (rowCount === 0) {
        throw createError('2FA is already enabled for this account', 409);
    }
    await invalidateCache(userId);
}

/**
 * [A-01] Аварийный сброс 2FA по логину — опора CLI `src/cli/reset-2fa.js`.
 *
 * Одним запросом, а не тремя, намеренно: снятие секрета и отзыв сессий обязаны
 * произойти вместе. Промежуточное состояние «2FA снята, а прежние сессии живы»
 * — это ровно то, чем воспользовался бы угонщик, ради которого сброс и
 * делается; транзакция в CLI дала бы то же самое, но ценой второго места, где
 * живёт SQL по `users` (см. границу AR-3а в шапке файла).
 *
 * @returns {Promise<{user_id:number, username:string, role:string}|null>}
 *          null — пользователя с таким логином нет.
 */
async function resetTotpByUsername(username) {
    const { rows } = await db.query(
        `UPDATE users
            SET totp_secret = NULL,
                totp_enabled = false,
                recovery_codes = NULL,
                sessions_revoked_at = NOW()
          WHERE username = $1
      RETURNING user_id, username, role`,
        [username]
    );
    if (!rows.length) return null;
    await invalidateCache(rows[0].user_id);
    return rows[0];
}

/**
 * [S-AUTH-6] Выдать ключ подключения 2FA: хэш и срок. Только аккаунту без
 * включённой 2FA; прежний ключ заменяется.
 *
 * Тем же UPDATE:
 *   - снимается отложенный секрет и коды начатой настройки — иначе секрет,
 *     полученный посторонним до выдачи ключа, «продолжился» бы у владельца,
 *     и тот включил бы 2FA на чужой аутентификатор;
 *   - снимается блокировка учётной записи: выдача ключа оператором — она же
 *     разблокировка (промахи ключа запирают только источник, а прежняя
 *     блокировка могла остаться от промахов 2FA).
 *
 * @returns {Promise<{user_id:number, username:string, role:string,
 *          totp_enrollment_expires_at:Date, was_locked_until:Date|null}|null>}
 *          null — логина нет или 2FA уже включена. `was_locked_until` —
 *          снятая действовавшая блокировка, иначе null.
 */
async function setEnrollmentToken(username, tokenHash, ttlMs) {
    const { rows } = await db.query(
        `UPDATE users u
            SET totp_enrollment_token_hash = $2,
                totp_enrollment_expires_at = NOW() + ($3 || ' milliseconds')::interval,
                totp_secret = NULL,
                recovery_codes = NULL,
                account_locked_until = NULL
           FROM (SELECT user_id, account_locked_until FROM users WHERE username = $1 FOR UPDATE) prev
          WHERE u.user_id = prev.user_id AND u.totp_enabled = false
      RETURNING u.user_id, u.username, u.role, u.totp_enrollment_expires_at,
                CASE WHEN prev.account_locked_until > NOW() THEN prev.account_locked_until END AS was_locked_until`,
        [username, tokenHash, String(ttlMs)]
    );
    if (!rows.length) return null;
    await invalidateCache(rows[0].user_id);
    return rows[0];
}

/** [S-AUTH-6] Хэш ключа подключения и действует ли он (срок — по часам БД). */
async function getEnrollmentToken(userId) {
    const { rows } = await db.query(
        `SELECT totp_enrollment_token_hash AS token_hash,
                COALESCE(totp_enrollment_expires_at > NOW(), false) AS active
           FROM users WHERE user_id = $1`,
        [userId]
    );
    return rows[0] || null;
}

/**
 * Включить 2FA — подтверждение настройки. [S-AUTH-6] Только с действующим
 * ключом подключения, и тем же UPDATE ключ гасится: проверка и погашение не
 * разделены окном, повторно ключ не сработает.
 *
 * @returns {Promise<boolean>} включена ли (false — ключ не тот, истёк или
 *          уже погашен)
 */
async function enableTotp(userId, enrollmentTokenHash) {
    const { rowCount } = await db.query(
        `UPDATE users SET totp_enabled = true,
                totp_enrollment_token_hash = NULL,
                totp_enrollment_expires_at = NULL
          WHERE user_id = $1 AND totp_enabled = false
            AND totp_enrollment_token_hash = $2
            AND totp_enrollment_expires_at > NOW()`,
        [userId, enrollmentTokenHash]
    );
    if (rowCount > 0) await invalidateCache(userId);
    return rowCount > 0;
}

/**
 * Записать новый набор кодов восстановления (выпуск при подтверждении 2FA).
 * Погашение кода идёт через `consumeRecoveryCode` — безусловная перезапись
 * для него небезопасна (N-18).
 */
async function setRecoveryCodes(userId, recoveryCodes) {
    await db.query('UPDATE users SET recovery_codes = $1 WHERE user_id = $2', [recoveryCodes, userId]);
    await invalidateCache(userId);
}

/**
 * [N-18] Погасить код восстановления, только если набор не менялся с момента
 * чтения: `expectedCodes` — то, что прочитал вызывающий, `remainingCodes` — то,
 * что должно остаться. Безусловная перезапись теряла параллельное погашение
 * (погашенный код возвращался) и пропускала один код дважды. 0 строк означает
 * «набор успели изменить» — перечитать и решить заново.
 *
 * @returns {Promise<boolean>} погашено ли
 */
async function consumeRecoveryCode(userId, expectedCodes, remainingCodes) {
    const { rowCount } = await db.query(
        `UPDATE users SET recovery_codes = $1::jsonb
          WHERE user_id = $2 AND recovery_codes = $3::jsonb`,
        [JSON.stringify(remainingCodes), userId, JSON.stringify(expectedCodes)]
    );
    if (rowCount > 0) await invalidateCache(userId);
    return rowCount > 0;
}

/** Полностью снять 2FA. */
async function disableTotp(userId) {
    await db.query(
        'UPDATE users SET totp_enabled = false, totp_secret = NULL, recovery_codes = NULL WHERE user_id = $1',
        [userId]
    );
    await invalidateCache(userId);
}

/**
 * [U-14] Запереть учётную запись целиком (промахи 2FA и повторной проверки
 * пароля). Более поздний срок, поставленный параллельно, не сокращается.
 */
async function lockUntil(userId, until) {
    await db.query(
        'UPDATE users SET account_locked_until = GREATEST(account_locked_until, $2) WHERE user_id = $1',
        [userId, until]
    );
    await invalidateCache(userId);
}

module.exports = {
    lockUntil,
    AUTH_PROJECTION,
    invalidateCache,
    findAuthProjection,
    findByLogin,
    getActivePasswordHash,
    getTotpState,
    getRole,
    create,
    updatePassword,
    revokeSessions,
    updateLastLogin,
    setTotpSecret,
    resetTotpByUsername,
    setEnrollmentToken,
    getEnrollmentToken,
    enableTotp,
    setRecoveryCodes,
    consumeRecoveryCode,
    disableTotp,
};
