const otplib = require('otplib');
const QRCode = require('qrcode');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const User = require('../models/User');
const logger = require('../utils/logger');
const cacheService = require('./cacheService');
const { createError } = require('../utils/helpers');

// [AR-3(а)] Здесь был хелпер `invalidateUserCache`, который приходилось звать
// после КАЖДОГО UPDATE по `users`, иначе логин до пяти минут читал устаревший
// `totp_enabled` из кэша authService. Теперь запись идёт через `models/User.js`,
// и сброс кэша — часть самой операции: звать его отсюда больше нечем и незачем.

// [N-60] Имя записи в аутентификаторе. У площадок разные секреты, а запись
// «InfraSafe: admin» была одна на всех — в приложении две неотличимые строки,
// и код от одной площадки уходил на другую. Площадка задаёт своё имя через
// TOTP_ISSUER; действует для НОВЫХ настроек 2FA, старые записи не меняются.
const DEFAULT_ISSUER = 'InfraSafe';
const ISSUER_MAX_LENGTH = 64;

function resolveIssuer(value = process.env.TOTP_ISSUER) {
    if (value === undefined || value === '') return DEFAULT_ISSUER;
    const issuer = value.trim();
    // Двоеточие — разделитель «issuer:label» в otpauth-URI.
    if (!issuer || issuer.length > ISSUER_MAX_LENGTH || issuer.includes(':')) {
        logger.warn(`TOTP_ISSUER отклонён (пусто, длиннее ${ISSUER_MAX_LENGTH} или с «:»), используется «${DEFAULT_ISSUER}»`);
        return DEFAULT_ISSUER;
    }
    return issuer;
}

// [N-60] Допуск по времени: соседнее окно в обе стороны (±1 шаг по 30 с).
// По умолчанию otplib 13 сверяет только ТЕКУЩЕЕ окно — код, набранный в конце
// окна, или часы телефона, ушедшие на десяток секунд, давали отказ. Именно
// ±1 шаг предполагал SEC-26 ниже: код живёт до 90 с, anti-replay — 120 с.
const TOTP_EPOCH_TOLERANCE_SECONDS = 30;
const RECOVERY_CODE_COUNT = 8;
const BCRYPT_ROUNDS = 12;

// SEC-26: the anti-replay TTL must outlast a TOTP code's validity window
// (otplib step 30s + ±1 step ≈ 90s). A 60s TTL evicted the code while it was
// still otplib-valid, leaving a ~30s replay gap. 120s closes it with margin.
const REPLAY_WINDOW_MS = 120000;

// SEC-28: recovery codes shown during setup are reused (not rotated) while a
// setup is in-flight, so a QR-page refresh / re-login does not silently
// invalidate codes the user already saved. The plaintext set lives only in
// this short-lived cache entry (bounds exposure), keyed per pending setup.
const RECOVERY_SETUP_CACHE_PREFIX = 'totp:setup:recovery:';
const RECOVERY_SETUP_CACHE_TTL_SECONDS = 900; // 15 min
// [N-18] Сколько раз перечитать набор кодов восстановления, проиграв гонку.
// Каждый проигрыш означает, что параллельный запрос УСПЕШНО погасил код, так
// что набор сокращается и больше трёх подряд — это уже не гонка, а шторм.
const RECOVERY_CONSUME_ATTEMPTS = 3;

// [S-AUTH-6] Ключ подключения 2FA. Без него знания пароля хватало, чтобы
// привязать свой аутентификатор к админу без 2FA раньше владельца. Ключ
// выдаёт CLI на хосте (create-admin, reset-2fa, issue-2fa-enrollment); в базе —
// только SHA-256 и срок. 128 бит случайности: медленный хэш не нужен.
const ENROLLMENT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const ENROLLMENT_TOKEN_BYTES = 16;
const hashEnrollmentToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const ZERO_HASH = Buffer.alloc(32);

function enrollmentError(message, statusCode, code) {
    const error = createError(message, statusCode);
    error.code = code;
    error.apiCode = code;
    return error;
}

/** Новый ключ и его хэш (create-admin кладёт хэш в свой INSERT). */
function newEnrollmentToken() {
    const token = crypto.randomBytes(ENROLLMENT_TOKEN_BYTES).toString('hex');
    return { token, hash: hashEnrollmentToken(token) };
}

/**
 * Выдать ключ подключения 2FA для логина. Прежний ключ заменяется.
 * @returns {Promise<{token:string, user:object, expiresAt:Date}|null>} null —
 *          логина нет или 2FA уже включена.
 */
async function issueEnrollmentToken(username) {
    const { token, hash } = newEnrollmentToken();
    const user = await User.setEnrollmentToken(username, hash, ENROLLMENT_TOKEN_TTL_MS);
    if (!user) return null;
    // Отложенный секрет снят в базе — его открытые коды восстановления из кэша
    // тоже: иначе confirm отдал бы коды от снятой настройки.
    await cacheService.invalidate(recoverySetupCacheKey(user.user_id));
    logger.info(`TOTP enrollment token issued for user ${user.user_id}`);
    return { token, user, expiresAt: user.totp_enrollment_expires_at };
}

/**
 * Сверить ключ подключения. Сравнение хэшей — за постоянное время, и оно
 * выполняется даже без выданного ключа. Отсутствие ключа в запросе — 400 (не
 * промах: так приходит старая закэшированная страница); неверный, истёкший
 * или погашенный — 403 ENROLLMENT_TOKEN_INVALID, контроллер оставляет его
 * промахом источника (authService.reserveEnrollmentAttempt).
 * @returns {Promise<string>} хэш предъявленного ключа (для погашения)
 */
async function assertEnrollmentToken(userId, token) {
    const candidate = typeof token === 'string' ? token.trim() : '';
    if (!candidate) {
        throw enrollmentError('Нужен ключ подключения 2FA — его выдаёт администратор системы', 400, 'ENROLLMENT_TOKEN_REQUIRED');
    }
    const providedHash = hashEnrollmentToken(candidate);
    const state = await User.getEnrollmentToken(userId);
    const stored = /^[0-9a-f]{64}$/.test(state?.token_hash || '') ? Buffer.from(state.token_hash, 'hex') : null;
    const equal = crypto.timingSafeEqual(stored || ZERO_HASH, Buffer.from(providedHash, 'hex'));
    if (!equal || !stored || state.active !== true) {
        throw enrollmentError('Ключ подключения 2FA неверен или истёк', 403, 'ENROLLMENT_TOKEN_INVALID');
    }
    return providedHash;
}

// SEC-106: anti-replay — track used TOTP codes to prevent reuse within validity window
const usedCodes = new Map();

// Evict expired anti-replay entries. Exported so the TTL boundary can be
// tested deterministically; the production interval below calls it on a timer.
function sweepExpiredCodes(now = Date.now()) {
    for (const [hash, expiresAt] of usedCodes.entries()) {
        if (now > expiresAt) usedCodes.delete(hash);
    }
}
setInterval(() => sweepExpiredCodes(), REPLAY_WINDOW_MS).unref();

function markCodeUsed(userId, code) {
    const hash = crypto.createHash('sha256').update(`${userId}:${code}`).digest('hex');
    if (usedCodes.has(hash)) return false;
    usedCodes.set(hash, Date.now() + REPLAY_WINDOW_MS);
    return true;
}

function recoverySetupCacheKey(userId) {
    return `${RECOVERY_SETUP_CACHE_PREFIX}${userId}`;
}

// AES-256-GCM encryption for TOTP secrets
const ALGORITHM = 'aes-256-gcm';
// [S-INJ-7] Без явной длины decipher принимает и усечённый тег (префикс
// настоящего, 4–15 байт), что удешевляет подделку шифротекста.
const AUTH_TAG_LENGTH = 16;

// SEC-104: use HKDF for proper key derivation instead of raw SHA-256
function getEncryptionKey() {
    const key = process.env.TOTP_ENCRYPTION_KEY;
    if (!key || key.length < 32) {
        throw new Error('TOTP_ENCRYPTION_KEY must be at least 32 characters');
    }
    return Buffer.from(
        crypto.hkdfSync('sha256', key, 'infrasafe-totp-v1', 'aes-encryption-key', 32)
    );
}

function encrypt(text) {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

function decrypt(encryptedText) {
    const key = getEncryptionKey();
    const [ivHex, authTagHex, encrypted] = encryptedText.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(authTag);
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

// [A-11] Форматы, которые вообще могут прийти в verifyCode. TOTP — ровно шесть
// цифр; код восстановления выдаётся генератором ниже как XXXX-XXXX-XXXX-XXXX
// из hex. [S-AUTH-5] Прежние коды XXXX-XXXX (32 бита) действительны до
// использования или перевыпуска — хранится их bcrypt-хэш, поэтому принимаются
// обе длины.
const TOTP_CODE_RE = /^\d{6}$/;
const RECOVERY_CODE_RE = /^[0-9A-F]{4}-[0-9A-F]{4}(?:-[0-9A-F]{4}-[0-9A-F]{4})?$/i;

/**
 * [A-11] Обёртка над otplib: библиотека бросает на любом токене вне своего
 * контракта, а для вызывающего это должно быть «неверный код», а не авария.
 * Проверка формата стоит выше, эта обёртка — защита от будущих расхождений.
 */
function verifyTotpSafely(secret, token) {
    try {
        return otplib.verifySync({ secret, token, epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS }).valid === true;
    } catch (error) {
        logger.warn(`TOTP verify отклонён библиотекой: ${error.message}`);
        return false;
    }
}

function generateRecoveryCodes() {
    const codes = [];
    for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
        // [S-AUTH-5] 64 бита: при 32 битах (randomBytes(4)) восемь кодов давали
        // перебору шанс 8/2^32 на попытку.
        const code = crypto.randomBytes(8).toString('hex').toUpperCase();
        codes.push(code.match(/.{4}/g).join('-'));
    }
    return codes;
}

async function hashRecoveryCodes(codes) {
    const hashed = await Promise.all(
        codes.map(code => bcrypt.hash(code, BCRYPT_ROUNDS))
    );
    return hashed;
}

async function generateSetup(userId, username, enrollmentToken) {
    // Reuse the pending secret if setup is in-flight.
    // Without this guard a user who opens the QR, refreshes, or re-logs-in
    // before scanning ends up with a fresh overwritten secret and the first
    // QR stops working — surfacing as "different OTPs" to the user.
    const existing = await User.getTotpState(userId);
    if (!existing) {
        throw new Error('User not found');
    }

    // [A-01] Включённой 2FA новый секрет не выдаётся НИКОГДА. Маршрут
    // `/auth/setup-2fa` авторизуется tempToken'ом, который выдаётся после ввода
    // одного пароля; пока эта ветка работала, знания пароля хватало, чтобы
    // подменить секрет (`totp_enabled` при записи не сбрасывался) и войти по
    // свежему OTP — то есть второй фактор обходился полностью. У владельца при
    // этом молча переставал работать аутентификатор.
    //
    // Легитимный сброс — `src/cli/reset-2fa.js` (доступ к хосту), после него
    // `totp_enabled=false` и setup снова разрешён.
    if (existing.totp_enabled) {
        throw createError('2FA is already enabled for this account', 409);
    }

    // [S-AUTH-6] Секрет (в том числе отложенный секрет начатой настройки)
    // выдаётся только предъявившему ключ подключения.
    await assertEnrollmentToken(userId, enrollmentToken);

    const isResume = Boolean(existing.totp_secret);

    let secret;
    if (isResume) {
        secret = decrypt(existing.totp_secret);
        logger.info(`TOTP setup resumed for user ${userId} — reusing pending secret`);
    } else {
        secret = otplib.generateSecret();
    }

    const otpauthUrl = otplib.generateURI({ issuer: resolveIssuer(), label: username, secret });
    const qrCodeDataUrl = await QRCode.toDataURL(otpauthUrl);

    // SEC-28: keep recovery codes stable for the duration of one setup. On a
    // resume, reuse the pending plaintext set from cache; only mint a fresh set
    // for a brand-new setup or when the cache has expired (graceful fallback).
    const cacheKey = recoverySetupCacheKey(userId);
    let plainRecoveryCodes = null;
    if (isResume) {
        try {
            const cached = await cacheService.get(cacheKey);
            if (Array.isArray(cached) && cached.length) {
                plainRecoveryCodes = cached;
            }
        } catch (err) {
            logger.error(`Failed to read pending recovery codes for user ${userId}: ${err.message}`);
        }
    }
    if (!plainRecoveryCodes) {
        plainRecoveryCodes = generateRecoveryCodes();
    }
    const hashedRecoveryCodes = await hashRecoveryCodes(plainRecoveryCodes);

    const encryptedSecret = encrypt(secret);

    await User.setTotpSecret(userId, encryptedSecret, JSON.stringify(hashedRecoveryCodes));

    // Best-effort: persist the plaintext set so a resume returns the same codes.
    try {
        await cacheService.set(cacheKey, plainRecoveryCodes, { ttl: RECOVERY_SETUP_CACHE_TTL_SECONDS });
    } catch (err) {
        logger.error(`Failed to cache pending recovery codes for user ${userId}: ${err.message}`);
    }

    logger.info(`TOTP setup initiated for user ${userId}`);

    // [M-4-contract] Открытые коды из setup не возвращаются: до confirm'а они
    // живут только в кэше (депозит выше), наружу их отдаёт confirmSetup.
    return {
        qrCodeUrl: qrCodeDataUrl,
        secret
    };
}

async function confirmSetup(userId, code, enrollmentToken) {
    const user = await User.getTotpState(userId);

    if (!user) {
        throw new Error('User not found');
    }

    if (user.totp_enabled) {
        // 409, не 500: повторный confirm (двойной клик) — не сбой сервера.
        throw createError('2FA is already enabled', 409);
    }
    if (!user.totp_secret) {
        throw new Error('2FA setup not initiated');
    }
    const enrollmentTokenHash = await assertEnrollmentToken(userId, enrollmentToken);

    // [N-19] Формат проверяется ДО otplib, как в verifyCode (A-11): на
    // нешестизначном значении библиотека бросает, и ответ был 500 вместо 400.
    const candidate = typeof code === 'string' ? code.trim() : '';
    const secret = decrypt(user.totp_secret);
    if (!TOTP_CODE_RE.test(candidate) || !verifyTotpSafely(secret, candidate)) {
        throw new Error('Invalid TOTP code');
    }

    // SEC-106: apply anti-replay to setup confirmation path too.
    // [N-17] Ключ дедупа — та же строка, что проверялась, а не сырой ввод.
    if (!markCodeUsed(userId, candidate)) {
        throw new Error('TOTP code already used');
    }

    // [S-AUTH-6] Включение и погашение ключа — один условный UPDATE: ключ мог
    // истечь или быть погашен параллельным подтверждением после сверки выше.
    if (!(await User.enableTotp(userId, enrollmentTokenHash))) {
        // Параллельный confirm успел включить 2FA этим же ключом — это не промах.
        if ((await User.getTotpState(userId))?.totp_enabled) {
            throw createError('2FA is already enabled', 409);
        }
        throw enrollmentError('Ключ подключения 2FA неверен или истёк', 403, 'ENROLLMENT_TOKEN_INVALID');
    }

    // [M-4] Коды восстановления показываются ЗДЕСЬ — один раз, в момент, когда
    // 2FA действительно включилась. Берём отложенный при setup открытый набор.
    let plainRecoveryCodes = null;
    try {
        const cached = await cacheService.get(recoverySetupCacheKey(userId));
        if (Array.isArray(cached) && cached.length) {
            plainRecoveryCodes = cached;
        }
    } catch (err) {
        logger.error(`Failed to read pending recovery codes for user ${userId}: ${err.message}`);
    }

    // Кэш мог протухнуть между setup и confirm (или Redis моргнул). Тогда
    // выпускаем свежий набор ПРЯМО СЕЙЧАС и перезаписываем хэши: отдать
    // пользователю пустоту нельзя — способа перевыпустить коды у него нет,
    // и он остался бы с 2FA без единого запасного ключа.
    if (!plainRecoveryCodes) {
        logger.warn(`Pending recovery codes lost for user ${userId} — issuing a fresh set at confirm`);
        plainRecoveryCodes = generateRecoveryCodes();
        const hashed = await hashRecoveryCodes(plainRecoveryCodes);
        await User.setRecoveryCodes(userId, JSON.stringify(hashed));
    }

    // SEC-28: the pending plaintext recovery codes are no longer needed once
    // 2FA is enabled — drop them from cache to minimise exposure.
    try {
        await cacheService.invalidate(recoverySetupCacheKey(userId));
    } catch (err) {
        logger.error(`Failed to clear pending recovery codes for user ${userId}: ${err.message}`);
    }

    logger.info(`TOTP 2FA enabled for user ${userId}`);
    return plainRecoveryCodes;
}

async function verifyCode(userId, code) {
    const state = await User.getTotpState(userId, { withRecoveryCodes: true });

    if (!state) {
        throw new Error('User not found');
    }

    const user = state;
    if (!user.totp_enabled || !user.totp_secret) {
        // 400, не 500: так приходит verify-2fa от админа, которому положена
        // настройка (requires2FASetup), — ошибка клиента, а не сервера.
        throw createError('2FA is not enabled for this user', 400);
    }

    // [A-11] Ветка выбирается ПО ФОРМАТУ, до обращения к otplib. Прежний код
    // отдавал библиотеке всё подряд, а она на не-шестизначном значении не
    // возвращает «неверно», а БРОСАЕТ (`Token must be 6 digits, got 9`) — то
    // есть вход по коду восстановления XXXX-XXXX заканчивался 500-й, до
    // bcrypt-ветки исполнение просто не доходило.
    const candidate = typeof code === 'string' ? code.trim() : '';
    const looksLikeTotp = TOTP_CODE_RE.test(candidate);
    const looksLikeRecovery = RECOVERY_CODE_RE.test(candidate);

    if (!looksLikeTotp && !looksLikeRecovery) {
        return { valid: false, reason: 'malformed_code' };
    }

    // Try TOTP code first
    const secret = decrypt(user.totp_secret);
    if (looksLikeTotp && verifyTotpSafely(secret, candidate)) {
        // SEC-106: prevent replay — same code cannot be used twice within 60s.
        // [N-17] По `candidate`, а не по сырому `code`: иначе `"123456 "` давал
        // другой ключ дедупа, и перехваченный код повторялся с пробелом.
        if (!markCodeUsed(userId, candidate)) {
            return { valid: false, reason: 'code_already_used' };
        }
        return { valid: true, method: 'totp' };
    }

    // Try recovery code
    if (!looksLikeRecovery) {
        return { valid: false };
    }
    return consumeRecoveryCode(userId, candidate.toUpperCase(), user.recovery_codes || []);
}

/**
 * [N-18] Найти и погасить код восстановления без гонки. Погашение условное
 * (`User.consumeRecoveryCode` пишет, только если набор не менялся с чтения);
 * проиграв параллельному запросу, перечитываем набор и ищем заново. Тот же код
 * во втором запросе к этому моменту уже исчез — вход по нему не пройдёт; другой
 * код находится в новом наборе и гасится поверх него, ничего не возвращая.
 */
async function consumeRecoveryCode(userId, normalizedCode, initialCodes) {
    let codes = initialCodes;
    for (let attempt = 0; attempt < RECOVERY_CONSUME_ATTEMPTS; attempt++) {
        const index = await findRecoveryCodeIndex(normalizedCode, codes);
        if (index === -1) return { valid: false };

        const remaining = codes.filter((_, i) => i !== index);
        if (await User.consumeRecoveryCode(userId, codes, remaining)) {
            logger.warn(`Recovery code used for user ${userId}, ${remaining.length} remaining`);
            return { valid: true, method: 'recovery' };
        }

        const fresh = await User.getTotpState(userId, { withRecoveryCodes: true });
        codes = (fresh && fresh.recovery_codes) || [];
    }
    logger.warn(`Recovery code for user ${userId} not consumed: the set kept changing under concurrent requests`);
    return { valid: false };
}

async function findRecoveryCodeIndex(normalizedCode, codes) {
    for (let i = 0; i < codes.length; i++) {
        if (await bcrypt.compare(normalizedCode, codes[i])) return i;
    }
    return -1;
}

async function disable(userId) {
    // Check if user is admin — admins cannot disable 2FA via API
    const role = await User.getRole(userId);

    if (role === null) {
        throw new Error('User not found');
    }

    if (role === 'admin') {
        throw new Error('Admins cannot disable 2FA');
    }

    await User.disableTotp(userId);

    logger.info(`TOTP 2FA disabled for user ${userId}`);
    return true;
}

module.exports = {
    issueEnrollmentToken,
    newEnrollmentToken,
    ENROLLMENT_TOKEN_TTL_MS,
    generateSetup,
    confirmSetup,
    verifyCode,
    disable,
    encrypt,
    decrypt,
    generateRecoveryCodes,
    hashRecoveryCodes,
    sweepExpiredCodes
};
