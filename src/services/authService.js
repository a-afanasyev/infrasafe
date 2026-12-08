const crypto = require('crypto');
const envFlags = require('../utils/envFlags');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const logger = require('../utils/logger');
const cacheService = require('./cacheService');
const User = require('../models/User');
const db = require('../config/database');
const { CircuitBreakerFactory } = require('../utils/circuitBreaker');
const AccountLockout = require('../models/AccountLockout');
const { normalizeSource } = require('../utils/clientSource');
const metrics = require('../observability/metrics');

// [R-32] Момент выпуска с точностью до миллисекунды. `iat` по спецификации —
// в секундах, и прежде рубеж отзыва сравнивался с ним с допуском 5 с
// (JWT_CUTOFF_SKEW_MS, Phase 13: усечение `iat` до секунды плюс расхождение
// часов реплик). Платой было окно: токен, выданный за <5 с до отзыва, отзыв
// переживал, а живой refresh-токен в этом окне продлевает сессию бесконечно —
// ротация выдаёт новые токены уже ПОСЛЕ рубежа. `iat_ms` снимает усечение без
// допуска. Остаётся расхождение часов приложения (`Date.now()`) и БД
// (`NOW()` в рубеже): в compose на одном хосте контейнеры делят часы ядра.
// `iat` выставляется из того же отсчёта, чтобы два поля не разошлись.
const issuedAt = () => {
    const ms = Date.now();
    return { iat: Math.floor(ms / 1000), iat_ms: ms };
};

// [M-6] Окно добросовестной гонки при реплее refresh-токена. Повтор в его
// пределах — почти наверняка две вкладки, обновляющие токен одновременно, или
// ретрай после потерянного ответа; за такое нельзя выкидывать пользователя со
// всех устройств. Повтор позже — почти наверняка кража.
//
// Плата за окно названа честно: вор, успевший повторить токен за первые
// секунды, массового отзыва избежит. Сам токен он всё равно не разменяет
// (401), а альтернатива — регулярные разлогины на ровном месте, то есть
// защита, которую отключат первой же жалобой.
const REFRESH_REUSE_GRACE_MS = 10_000;

// SEC-11: upper bound (exclusive) for the randomized lockout jitter added on
// top of the base 15-min window. A few minutes of crypto-random jitter makes
// the lockout window non-deterministic so it cannot be synchronized against
// by a distributed brute-force attack. crypto.randomInt is a CSPRNG — never
// use Math.random for this.
const LOCKOUT_JITTER_MAX_MS = 3 * 60 * 1000; // up to 3 minutes

// [N-03] Ключ счётчика промахов второго фактора в `account_lockout`. Привязан к
// ПОЛЬЗОВАТЕЛЮ, а не к введённому логину: успешный вход по паролю сбрасывает
// счётчик логина, и общий счётчик обнулялся бы перед каждой серией перебора.
// Префикс зарезервирован — authenticateUser отвергает такие логины (см. там).
const TWO_FA_LOCKOUT_PREFIX = '2fa:user:';
const twoFaLockoutKey = (userId) => `${TWO_FA_LOCKOUT_PREFIX}${userId}`;

// [аудит #12, п. 9] Парольные промахи считаются по ИСТОЧНИКУ, а не по учётной
// записи. Раньше ключом была строка логина, а блокировка зеркалилась в
// `users.account_locked_until`: аноним пятью неверными паролями закрывал
// администратору вход на 15 минут с ЛЮБОГО адреса — и мог повторять это
// бесконечно. (Действующие сессии это не обрывало: с S-AUTH-1 middleware
// столбец не проверяет; закрывался именно вход.)
//
// Теперь два счётчика, оба в `account_lockout`:
//   `src:<источник>|<субъект>` — порог 5. Запирает только этот источник.
//       Субъект — `uid:<id>` для существующей записи (логин и e-mail делят
//       счётчик) или `login:<хэш>` для несуществующей (сама строка не
//       хранится: в поле логина часто вставляют пароль).
//   `acct:<субъект>` — порог 50, все источники вместе. Одному адресу его не
//       набрать (он заперт после пяти), а распределённый перебор не получает
//       бесконечных попыток. Приостанавливает только НОВЫЕ входы по паролю.
//       Ведётся и для несуществующего логина: иначе ветка «записи нет» делала
//       бы на два запроса к БД меньше и отличалась бы временем ответа.
// Ни тот, ни другой не пишет `users.account_locked_until`: парольный перебор
// больше не закрывает вход владельцу с другого адреса. Блокировку учётной записи целиком
// по-прежнему ставят промахи второго фактора и повторной проверки пароля —
// до них аноним без пароля не доходит.
//
// Все ключи, которые может породить аноним, начинаются с `src:`/`acct:` и в
// ключ 2FA (`2fa:user:<id>`) попасть не могут.
const ACCOUNT_BRAKE_MAX_ATTEMPTS = 50;
// [Q-15] Повторная проверка пароля (смена пароля, отключение 2FA) — свой ключ
// по user_id; раньше ключом было голое имя пользователя в той же таблице.
const reauthLockoutKey = (userId) => `reauth:uid:${userId}`;
// Префиксы всех ключей `account_lockout` — имя пользователя с ними запрещено.
const LOCKOUT_KEY_PREFIX_RE = /^(src|acct|2fa|reauth):/i;
const loginKeyHash = (login) => crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 32);
const lockoutSubject = (user, login) => (user ? `uid:${user.user_id}` : `login:${loginKeyHash(login)}`);
const sourceLockoutKey = (source, subject) => `src:${source}|${subject}`;
// [S-AUTH-6] Промахи ключа подключения 2FA — по ИСТОЧНИКУ, как парольные: знающий
// пароль иначе запирал бы ещё не подключившего 2FA владельца пятью промахами
// раз в 15 минут. Субъект `enroll:uid:<id>` не совпадает ни с одним парольным
// (`uid:`/`login:`), поэтому успешный вход по паролю этот счётчик не сбрасывает.
const enrollmentSubject = (userId) => `enroll:uid:${userId}`;
const accountBrakeKey = (subject) => `acct:${subject}`;

// [S-INJ-1] Границы нового пароля и email. 72 байта — предел bcrypt; 254 — RFC 5321.
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES = 72;
const EMAIL_MAX_LENGTH = 254;

// [S-AUTH-10] Введённый логин в лог не пишем: пользователи вставляют в это поле
// пароль. В записи остаётся короткий хэш — связать строки одного логина можно,
// прочитать значение нельзя.
const loginHash = (login) => crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 12);

// SEC-11: response-latency timing oracle defense. The locked path throws
// ACCOUNT_LOCKED *before* reaching the real verifyPassword bcrypt.compare, so a
// locked account would otherwise respond noticeably faster than a not-locked
// wrong-password attempt (which pays the full bcrypt cost at saltRounds=12). An
// attacker measuring latency could distinguish locked vs not-locked accounts.
// To equalize timing we run a dummy bcrypt.compare against this pre-computed
// hash before throwing. The hash is computed once at module load with the same
// cost factor (12) used for real password hashing. The comparison result is
// always discarded and can never influence control flow. The hash is a
// hardcoded, precomputed cost-12 bcrypt of 'infrasafe-timing-equalizer' so we
// never call bcrypt at module load (calling bcrypt.hashSync at import time
// crashes under test suites that mock bcrypt before requiring this module).
const DUMMY_BCRYPT_HASH = '$2b$12$jfn044haTXlloOeWWFxnveZDkZDp/Vj9q/KUmUy.SDnF3etQaaBTm';

class AuthService {
    constructor() {
        this.saltRounds = 12;
        if (!process.env.JWT_SECRET) {
            throw new Error('JWT_SECRET environment variable is not defined');
        }
        this.jwtSecret = process.env.JWT_SECRET;
        if (!process.env.JWT_REFRESH_SECRET) {
            throw new Error('JWT_REFRESH_SECRET environment variable is required');
        }
        this.jwtRefreshSecret = process.env.JWT_REFRESH_SECRET;
        // [SEC-34h] 2FA temp-tokens (scope:'2fa') are signed with a dedicated
        // secret so they form a distinct credential class from access tokens.
        // dev/test may leave JWT_2FA_SECRET unset → fall back to JWT_SECRET.
        // In production env.js fails fast if it is missing OR equal to JWT_SECRET.
        this.jwt2faSecret = process.env.JWT_2FA_SECRET || this.jwtSecret;
        this.jwtExpiresIn = process.env.JWT_EXPIRES_IN || '1h';
        this.refreshTokenExpiresIn = '7d';
        this.cachePrefix = 'auth';
        this.maxLoginAttempts = 5;
        this.lockoutDuration = 15 * 60 * 1000; // 15 минут

        // ARCH-102: circuit breaker for blacklist DB lookups. [N-24] Ни сбой БД,
        // ни открытый предохранитель (CIRCUIT_OPEN, fallback не задан) не дают
        // «не в списке»: в production — отказ (fail-closed, 503), в dev/test и
        // при AUTH_BLACKLIST_FAIL_OPEN=true — пропуск с warn. См. isTokenBlacklisted.
        this.blacklistBreaker = CircuitBreakerFactory.createDatabaseBreaker('BlacklistDB');

        // Periodic cleanup of expired blacklisted tokens (every hour)
        this.cleanupIntervalId = setInterval(() => {
            this.cleanupExpiredTokens().catch(err => {
                logger.error(`Ошибка периодической очистки токенов: ${err.message}`);
            });
        }, 60 * 60 * 1000);
        // Allow the process to exit even if the interval is active
        if (this.cleanupIntervalId && this.cleanupIntervalId.unref) {
            this.cleanupIntervalId.unref();
        }

        // Phase 12B.3 follow-up: periodic cleanup of stale account_lockout rows
        // (mitigates login-flood table growth DoS noted in code review).
        this.lockoutCleanupIntervalId = setInterval(() => {
            AccountLockout.cleanup().then(deleted => {
                if (deleted > 0) {
                    logger.info(`account_lockout cleanup: removed ${deleted} stale rows`);
                }
            }).catch(err => {
                logger.error(`Ошибка очистки account_lockout: ${err.message}`);
            });
        }, 60 * 60 * 1000); // every hour
        if (this.lockoutCleanupIntervalId && this.lockoutCleanupIntervalId.unref) {
            this.lockoutCleanupIntervalId.unref();
        }
    }

    // Регистрация нового пользователя
    async registerUser(userData) {
        try {
            const { username, email, password } = userData;
            const role = 'user';

            // Валидация входных данных
            this.validateUserData({ username, email, password });

            // Проверяем, существует ли пользователь
            const existingUser = await this.findUserByUsernameOrEmail(username, email);
            if (existingUser) {
                const error = new Error('Пользователь с таким именем или email уже существует');
                error.code = 'USER_EXISTS';
                throw error;
            }

            // Хэшируем пароль
            const hashedPassword = await this.hashPassword(password);

            // Создаем пользователя в базе данных
            const newUser = await User.create({
                username, email, passwordHash: hashedPassword, role
            });

            // [аудит #12, п. 10] В лог — идентификатор, а не логин и e-mail.
            logger.info(`Новый пользователь зарегистрирован: user_id=${newUser.user_id}`);

            // Возвращаем пользователя без пароля
            return {
                user_id: newUser.user_id,
                username: newUser.username,
                email: newUser.email,
                role: newUser.role,
                created_at: newUser.created_at,
                is_active: newUser.is_active
            };
        } catch (error) {
            logger.error(`Ошибка регистрации пользователя: ${error.message}`);
            throw error;
        }
    }

    // Аутентификация пользователя
    /**
     * @param {string} login - имя пользователя или e-mail
     * @param {string} password
     * @param {string} [clientIp] - `req.ip`; источник для счётчика промахов
     */
    async authenticateUser(login, password, clientIp) {
        try {
            // Phase 12 follow-up: input-length guard before touching DB/PK
            // [N-03] Логины и ключи 2FA живут в одной таблице `account_lockout`.
            // Без этого отказа аноним, набравший `2fa:user:<id>`, накручивал бы
            // счётчик второго фактора чужого аккаунта — и один промах самого
            // владельца запирал бы его. Настоящий логин такой формы быть не может.
            if (typeof login !== 'string' || login.length === 0 || login.length > 255
                || login.startsWith(TWO_FA_LOCKOUT_PREFIX)) {
                const error = new Error('Неверное имя пользователя или пароль');
                error.code = 'INVALID_CREDENTIALS';
                throw error;
            }

            // Пользователь ищется ДО проверки блокировки: ключ счётчика
            // строится по учётной записи (логин и e-mail делят его), а для
            // несуществующей — по хэшу введённой строки. Обе ветки дальше
            // проходят одни и те же шаги, поэтому ни ответ, ни время не
            // выдают, существует ли запись.
            const user = await this.findUserByUsernameOrEmail(login, login);
            const subject = lockoutSubject(user, login);
            const sourceKey = sourceLockoutKey(normalizeSource(clientIp), subject);
            const brakeKey = accountBrakeKey(subject);

            // [Q-11] Попытка резервируется ДО сверки пароля (см. reserveLoginAttempt):
            // промах уже засчитан, и на неверном пароле писать больше нечего.
            await this.reserveLoginAttempt(sourceKey, brakeKey);

            if (!user) {
                // [аудит #12, п. 8] Пароль «сверяется» всегда: без фиктивного
                // bcrypt несуществующий логин отвечал на порядок быстрее
                // существующего и выдавал себя временем ответа.
                await this._timingEqualizerDelay();
                const error = new Error('Неверное имя пользователя или пароль');
                error.code = 'INVALID_CREDENTIALS';
                throw error;
            }

            // `users.account_locked_until` — блокировка учётной записи целиком.
            // Парольные промахи её больше не ставят (см. шапку файла); сюда
            // она приходит от промахов второго фактора и повторной проверки
            // пароля, и вход обязан её уважать.
            if (user.account_locked_until && new Date(user.account_locked_until).getTime() > Date.now()) {
                logger.warn(`Account lockout active (authoritative check) for user_id=${user.user_id}`);
                // [Q-11] Резервация здесь НЕ возвращается, хотя пароль не
                // сверялся: лишние запросы сделали бы ветку отличимой по
                // времени от несуществующего логина.
                await this._timingEqualizerDelay();
                const error = new Error('Аккаунт временно заблокирован. Попробуйте позже.');
                error.code = 'ACCOUNT_LOCKED';
                throw error;
            }

            // Проверяем пароль. Если bcrypt бросит — резервация остаётся
            // засчитанным промахом (fail-closed): исход сверки неизвестен.
            const isPasswordValid = await this.verifyPassword(password, user.password_hash);
            if (!isPasswordValid) {
                const error = new Error('Неверное имя пользователя или пароль');
                error.code = 'INVALID_CREDENTIALS';
                throw error;
            }

            // [аудит #12, п. 8] Признак «деактивирован» раскрывается только
            // после верного пароля. Раньше проверка стояла до сверки: аноним
            // узнавал, что запись существует и выключена, и по ответу, и по
            // времени (ветка не доходила до bcrypt).
            if (!user.is_active) {
                const error = new Error('Аккаунт деактивирован');
                error.code = 'ACCOUNT_DISABLED';
                throw error;
            }

            // Счётчик своего источника сбрасывается. Общий тормоз — нет [R-11]:
            // иначе распределённый перебор получал бы свежие 50 попыток после
            // каждого входа владельца. Из тормоза возвращается только
            // резервация самого этого входа (он не промах); накопленные
            // промахи уходят по времени — окно счёта 24 ч (AccountLockout.
            // reserveAttempt) или истечение блокировки.
            await this.clearFailedAttempts(sourceKey);
            await AccountLockout.releaseAttempt(brakeKey, ACCOUNT_BRAKE_MAX_ATTEMPTS);

            // Обновляем время последнего входа
            await this.updateLastLogin(user.user_id);

            logger.info(`Пользователь ${user.username} успешно аутентифицирован`);

            // Возвращаем пользователя без пароля
            return {
                user_id: user.user_id,
                username: user.username,
                email: user.email,
                role: user.role,
                last_login: new Date().toISOString(),
                is_active: user.is_active,
                totp_enabled: user.totp_enabled || false
            };
        } catch (error) {
            logger.error(`Ошибка аутентификации: ${error.message}`);
            throw error;
        }
    }

    // Генерация временного токена для 2FA (5 мин, scope: 2fa)
    generateTempToken(user) {
        return jwt.sign(
            { user_id: user.user_id, username: user.username, role: user.role, scope: '2fa', ...issuedAt() },
            this.jwt2faSecret,
            // [A-02-jti] см. generateTokens: без jti два входа в одну секунду
            // дают один и тот же temp-токен, и погашение первого (шаг 2FA
            // терминальный) ломает второй — честный логин получает «уже
            // использован».
            { expiresIn: '5m', issuer: 'infrasafe-api', audience: 'infrasafe-client', jwtid: crypto.randomUUID() }
        );
    }

    // Верификация временного токена для 2FA
    // SEC-4: also reject temp tokens issued before the user's most recent
    // password change so a mid-session password change invalidates any
    // outstanding 2FA temp token (mirrors the access/refresh cutoff check).
    // H-1/H-2: uses getUserForAuth (uncached) + rejects inactive/locked users —
    // previously a deactivated or locked-out user could still complete 2FA
    // with a still-valid temp token issued before the lockout/deactivation.
    async verifyTempToken(token) {
        const decoded = jwt.verify(token, this.jwt2faSecret, {
            algorithms: ['HS256'],
            issuer: 'infrasafe-api',
            audience: 'infrasafe-client'
        });
        if (decoded.scope !== '2fa') {
            throw new Error('Invalid token scope');
        }

        const user = await this.getUserForAuth(decoded.user_id);
        if (!user) {
            throw new Error('User not found');
        }
        if (user.is_active === false) {
            throw new Error('User not found');
        }
        if (user.account_locked_until && new Date(user.account_locked_until) > new Date()) {
            throw new Error('Account is locked');
        }
        if (this._isIssuedBeforeCutoff(decoded, user)) {
            throw new Error('Temp token issued before password change');
        }

        return decoded;
    }

    // Генерация JWT токена
    generateTokens(user) {
        try {
            const payload = {
                user_id: user.user_id,
                username: user.username,
                email: user.email,
                role: user.role,
                ...issuedAt()
            };

            // [A-02-jti] `jti` делает каждый выпуск уникальной СТРОКОЙ.
            // Без него payload refresh-токена — это `{user_id, type}` плюс
            // `iat`/`exp` в СЕКУНДАХ, то есть два выпуска в пределах одной
            // секунды дают побайтово одинаковый токен. Чёрный список ключуется
            // по хэшу строки, поэтому такой «новый» токен рождался уже
            // погашенным — а после A-02 повтор им отзывает ВСЕ сессии
            // пользователя. Совпадение по секунде не должно выглядеть кражей.
            // Наблюдалось вживую и на temp-токенах («Temporary token has
            // already been used» на честном логине).
            const accessToken = jwt.sign(payload, this.jwtSecret, {
                expiresIn: this.jwtExpiresIn,
                issuer: 'infrasafe-api',
                audience: 'infrasafe-client',
                jwtid: crypto.randomUUID()
            });

            const refreshToken = jwt.sign(
                { user_id: user.user_id, type: 'refresh', ...issuedAt() },
                this.jwtRefreshSecret,
                {
                    expiresIn: this.refreshTokenExpiresIn,
                    issuer: 'infrasafe-api',
                    audience: 'infrasafe-client',
                    jwtid: crypto.randomUUID()
                }
            );

            return {
                accessToken,
                refreshToken,
                tokenType: 'Bearer',
                expiresIn: this.jwtExpiresIn
            };
        } catch (error) {
            logger.error(`Ошибка генерации токенов: ${error.message}`);
            throw error;
        }
    }

    // [DE-4] `verifyToken()` удалён 2026-08-05. Боевой путь верификации —
    // `middleware/auth.js` (собственный `verifyJwt`), этот метод не вызывал
    // никто, но 7 тестов давали ему покрытие. Опасен был именно тем, что
    // выглядел готовым к употреблению: пользователя он читал через
    // закэшированный `findUserById`, а не через `getUserForAuth`, введённый
    // специально под H-1/H-2 — подключение его как реального пути тихо
    // вернуло бы обе уязвимости.

    // ARCH-105: Atomic refresh token rotation — blacklist BEFORE generating new tokens
    async refreshToken(refreshToken) {
        try {
            const decoded = jwt.verify(refreshToken, this.jwtRefreshSecret, {
                algorithms: ['HS256'],
                issuer: 'infrasafe-api',
                audience: 'infrasafe-client'
            });

            if (decoded.type !== 'refresh') {
                const error = new Error('Недействительный refresh токен');
                error.code = 'INVALID_REFRESH_TOKEN';
                throw error;
            }

            // Atomic consume: blacklist first, fail if already consumed (UNIQUE on token_hash)
            const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
            try {
                // [A-02] `reason='rotation'` отличает израсходованный при
                // ротации токен от погашенного логаутом: отзыв всего семейства
                // сессий — ответ на КРАЖУ, и вешать его на обычный выход
                // нельзя (миграция 044).
                await db.query(
                    `INSERT INTO token_blacklist (token_hash, expires_at, blacklisted_at, reason)
                     VALUES ($1, to_timestamp($2), NOW(), 'rotation')`,
                    [tokenHash, decoded.exp]
                );
            } catch (dbError) {
                if (dbError.code === '23505') { // UNIQUE violation — already consumed
                    // [M-6] Реплей — сигнал компрометации, а не просто «этот
                    // токен уже израсходован». Отзываем всё семейство, если
                    // повтор не укладывается в окно добросовестной гонки.
                    await this._handleRefreshReuse(decoded.user_id, tokenHash);
                    const error = new Error('Refresh token already used');
                    error.code = 'TOKEN_REUSE';
                    throw error;
                }
                throw dbError;
            }

            const user = await this.findUserById(decoded.user_id);
            if (!user || !user.is_active) {
                const error = new Error('Пользователь не найден или деактивирован');
                error.code = 'USER_NOT_FOUND';
                throw error;
            }

            // Phase 13: defense-in-depth cutoff check — generic message to avoid
            // leaking that the password was changed (middleware also enforces).
            if (this._isIssuedBeforeCutoff(decoded, user)) {
                const error = new Error('Недействительный refresh токен');
                error.code = 'INVALID_REFRESH_TOKEN';
                throw error;
            }

            // Генерируем новые токены
            const tokens = this.generateTokens(user);

            logger.info(`Токены обновлены для пользователя ${user.username}`);
            return tokens;
        } catch (error) {
            logger.error(`Ошибка обновления токена: ${error.message}`);
            throw error;
        }
    }

    // Выход из системы (добавление токена в черный список)
    async logout(token) {
        try {
            await this.blacklistToken(token, 'logout');
            logger.info('Пользователь вышел из системы');
            return { message: 'Выход выполнен успешно' };
        } catch (error) {
            logger.error(`Ошибка выхода из системы: ${error.message}`);
            throw error;
        }
    }

    // Смена пароля
    async changePassword(userId, currentPassword, newPassword) {
        try {
            // [M-5] Проверка текущего пароля идёт через общий reauth-путь:
            // раньше здесь был свой `verifyPassword` без счётчика попыток, то
            // есть второй бесплатный оракул пароля рядом с disable-2fa. Он же
            // отвергает заблокированный аккаунт — до этой правки владелец
            // украденного токена мог сменить пароль во время блокировки.
            const verdict = await this.verifyReauthPassword(userId, currentPassword);
            if (!verdict.ok) {
                if (verdict.reason === 'no_user') {
                    const error = new Error('Пользователь не найден');
                    error.code = 'USER_NOT_FOUND';
                    throw error;
                }
                const error = new Error('Неверный текущий пароль');
                error.code = 'INVALID_CURRENT_PASSWORD';
                throw error;
            }

            // Валидируем новый пароль
            // Phase 13: tag validatePassword failures so controller maps them to 400
            try {
                this.validatePassword(newPassword);
            } catch (err) {
                err.code = 'INVALID_PASSWORD';
                throw err;
            }

            // Хэшируем новый пароль
            const hashedNewPassword = await this.hashPassword(newPassword);

            // Обновляем пароль в базе данных
            // [AR-3(а)] Сброс кэша — внутри модели: раньше о нём надо было помнить
            // здесь, иначе следующая проверка читала устаревший password_changed_at.
            await User.updatePassword(userId, hashedNewPassword);

            logger.info(`Пароль изменен для пользователя ID: ${userId}`);
            return { message: 'Пароль успешно изменен' };
        } catch (error) {
            logger.error(`Ошибка смены пароля: ${error.message}`);
            throw error;
        }
    }

    // Хэширование пароля
    async hashPassword(password) {
        return await bcrypt.hash(password, this.saltRounds);
    }

    /**
     * Returns true if the given token was issued before the user's cutoff
     * (by `iat_ms`, see issuedAt; a token without it — by `iat`, so one issued
     * in the cutoff's own second is revoked). Used by auth middleware,
     * refreshToken and verifyTempToken to bulk-invalidate every JWT for a user
     * without per-token blacklisting.
     *
     * [M-6] Рубежа два, и берётся ПОЗДНЕЙШИЙ:
     *   * `password_changed_at` — смена пароля (миграция 016);
     *   * `sessions_revoked_at` — явный «выйти на всех устройствах» и
     *     автоматический отзыв при реплее refresh-токена (миграция 043).
     * Максимум, а не первый непустой: иначе у любого, кто когда-либо менял
     * пароль, отзыв сессий тихо не срабатывал бы.
     */
    _isIssuedBeforeCutoff(decoded, user) {
        const cutoffs = [user.password_changed_at, user.sessions_revoked_at]
            .filter(Boolean)
            .map((value) => new Date(value).getTime())
            .filter((ms) => Number.isFinite(ms));
        if (cutoffs.length === 0) return false;
        if (typeof decoded.iat !== 'number') return true;
        const issuedMs = Number.isFinite(decoded.iat_ms) ? decoded.iat_ms : decoded.iat * 1000;
        // `<=`: node-pg отдаёт рубеж Date'ом, усечённым до миллисекунды.
        return issuedMs <= Math.max(...cutoffs);
    }

    /**
     * [M-6] Отозвать все сессии пользователя.
     *
     * Ошибку намеренно НЕ глотаем: молчаливый провал означал бы, что
     * пользователю сказали «выкинули всех», а на деле нет — худший исход из
     * возможных для этой операции.
     */
    async revokeAllSessions(userId, reason = 'manual') {
        await User.revokeSessions(userId);
        logger.warn(`Все сессии пользователя user_id=${userId} отозваны (причина: ${reason})`);
    }

    /**
     * [M-6] Реакция на реплей refresh-токена.
     *
     * Реплей означает, что одним и тем же токеном воспользовались дважды.
     * При ротации это возможно в двух случаях: токен украден (вор и жертва
     * гонятся за одной цепочкой) — либо клиент добросовестно отправил запрос
     * повторно: две вкладки обновляются одновременно, или ретрай после
     * потерянного ответа.
     *
     * Отличить вора от жертвы нельзя, поэтому отзыв выкидывает обоих — это
     * стандартная плата rotation-схем. Но выкидывать пользователя со всех
     * устройств из-за гонки вкладок недопустимо, поэтому смотрим, КОГДА
     * токен был погашен: добросовестная гонка укладывается в секунды.
     *
     * Не удалось прочитать отметку — трактуем как кражу: ложный разлогин
     * лечится входом, пропущенная кража — нет.
     *
     * @returns {Promise<boolean>} были ли отозваны сессии
     */
    async _handleRefreshReuse(userId, tokenHash) {
        let elapsedMs = null;
        let reason = null;
        try {
            const { rows } = await db.query(
                'SELECT blacklisted_at, reason FROM token_blacklist WHERE token_hash = $1',
                [tokenHash]
            );
            if (rows[0] && rows[0].blacklisted_at) {
                elapsedMs = Date.now() - new Date(rows[0].blacklisted_at).getTime();
            }
            if (rows[0]) reason = rows[0].reason;
        } catch (error) {
            logger.warn(`Реплей refresh: не удалось прочитать строку списка: ${error.message}`);
        }

        // [A-02] Отзыв семейства — ответ на КРАЖУ, а не на любое повторное
        // предъявление. Токен, погашенный ЛОГАУТОМ или 2FA-шагом, предъявлен
        // повторно обычным клиентом: это 401, но выкидывать человека со всех
        // устройств за то, что он вышел на одном, нельзя.
        //
        // `reason IS NULL` — строки, записанные ДО миграции 044. Для них
        // поведение остаётся прежним (решает отметка времени ниже): менять его
        // здесь значило бы молча развернуть уже принятое решение «неизвестность
        // трактуем как кражу — ложный разлогин чинится входом, пропущенная
        // кража нет». Окно ограничено сроком жизни refresh-токена.
        if (reason && reason !== 'rotation') {
            logger.warn(
                `Повтор токена, погашенного не ротацией (reason=${reason}), для user_id=${userId} ` +
                '— сессии не отзываются'
            );
            return false;
        }

        if (elapsedMs !== null && elapsedMs <= REFRESH_REUSE_GRACE_MS) {
            logger.warn(
                `Реплей refresh для user_id=${userId} в пределах окна гонки ` +
                `(${elapsedMs} мс) — сессии не отзываются`
            );
            return false;
        }

        try {
            await this.revokeAllSessions(userId, 'refresh-token-reuse');
            return true;
        } catch (error) {
            // Клиент обязан увидеть TOKEN_REUSE, а не ошибку БД: иначе реплей
            // выглядел бы как временный сбой и клиент бы его повторил.
            logger.error(`Реплей refresh: отзыв сессий не выполнен: ${error.message}`);
            return false;
        }
    }

    // Проверка пароля
    async verifyPassword(password, hash) {
        return await bcrypt.compare(password, hash);
    }

    // Поиск пользователя по ID
    async findUserById(userId) {
        try {
            const cacheKey = `${this.cachePrefix}:user:${userId}`;

            // [SEC-27] 5-min cache. NOT used for auth-decision reads (middleware
            // calls getUserForAuth instead — H-1/H-2 fix) since a lockout or
            // deactivation must take effect immediately, not after up to 5 min.
            // Kept here for lower-criticality callers (e.g. getProfile).
            const cached = await cacheService.get(cacheKey, { ttl: 300 }); // 5 минут
            if (cached) {
                return cached;
            }

            const user = await User.findAuthProjection(userId);
            if (user) {
                await cacheService.set(cacheKey, user, { ttl: 300 });
                return user;
            }

            return null;
        } catch (error) {
            logger.error(`Ошибка поиска пользователя по ID: ${error.message}`);
            throw error;
        }
    }

    // H-1/H-2: uncached PK read used by every auth-decision path (JWT/refresh/
    // temp-token middleware). A lockout or deactivation must be enforced on
    // the very next request, not masked for up to 5 min by findUserById's
    // cache. One extra PK SELECT per authenticated request — comparable cost
    // to the existing per-request token_blacklist SELECT.
    async getUserForAuth(userId) {
        return User.findAuthProjection(userId);
    }

    // Поиск пользователя по имени или email
    async findUserByUsernameOrEmail(login, email = null) {
        try {
            return await User.findByLogin(login, email);
        } catch (error) {
            logger.error(`Ошибка поиска пользователя: ${error.message}`);
            throw error;
        }
    }

    // Валидация данных пользователя
    // AUD-005: tag username/email failures with VALIDATION_ERROR (and password
    // failures with INVALID_PASSWORD via validatePassword) so the register
    // controller maps them to 400 instead of a generic 500.
    validateUserData({ username, email, password }) {
        // [Q-16] Тип — первым: число или массив падали на .trim() → 500.
        if (typeof username !== 'string' || username.trim().length < 3) {
            const err = new Error('Имя пользователя должно содержать минимум 3 символа');
            err.code = 'VALIDATION_ERROR';
            throw err;
        }

        // [R-06] Пробел по краям или невидимый символ отвергаются, а не
        // обрезаются: ` 2fa:user:1` обходил проверку префикса ниже, и в базу
        // ложилось не то, что проверялось. При отказе сохраняется ровно
        // проверенная строка. Вход сравнивает имя точно, так что ` admin` —
        // просто несуществующий логин.
        if (username !== username.trim() || /[\p{Cc}\p{Cf}]/u.test(username)) {
            const err = new Error('Имя пользователя не может начинаться или заканчиваться пробелом и содержать управляющие символы');
            err.code = 'VALIDATION_ERROR';
            throw err;
        }

        // [N-03, Q-15] Имя с префиксом ключа `account_lockout` (`src:`, `acct:`,
        // `2fa:`, `reauth:`) запрещено. Сами ключи из имени больше не строятся,
        // но такое имя — заготовка для коллизии при следующей правке ключей,
        // а законного применения у него нет.
        if (LOCKOUT_KEY_PREFIX_RE.test(username)) {
            const err = new Error('Имя пользователя не может начинаться с «src:», «acct:», «2fa:» или «reauth:»');
            err.code = 'VALIDATION_ERROR';
            throw err;
        }

        // [S-INJ-1] Длина проверяется ДО regex: email-regex с тремя жадными
        // классами квадратичен на строке без «@» — 50 000 точек давали ~1,5 с.
        // 254 — предел RFC 5321 для адреса.
        if (typeof email !== 'string' || email.length > EMAIL_MAX_LENGTH
            || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            const err = new Error('Некорректный email адрес');
            err.code = 'VALIDATION_ERROR';
            throw err;
        }

        this.validatePassword(password);
    }

    // Валидация НОВОГО пароля (регистрация, смена пароля, CLI). На входе не
    // вызывается — там пароль только сравнивается с хэшем.
    //
    // [S-INJ-1, аудит 05.11.2026] Прежний `/(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/`
    // без якоря был квадратичным: на строке без заглавной каждая стартовая
    // позиция сканировала остаток — 100 000 символов блокировали event loop на
    // 6 с, 1 МБ тела — на минуты. Любой аутентифицированный пользователь мог
    // положить API одним change-password. Теперь: тип и длина — первыми,
    // классы символов — тремя линейными проверками.
    //
    // Предел — в БАЙТАХ UTF-8, а не в символах: bcrypt хэширует первые 72 байта,
    // и два разных пароля по 73 байта давали один хэш. `.length` считает
    // UTF-16-единицы и этого не видит.
    validatePassword(password) {
        if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
            const err = new Error(`Пароль должен содержать минимум ${PASSWORD_MIN_LENGTH} символов`);
            err.code = 'INVALID_PASSWORD';
            throw err;
        }

        if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) {
            const err = new Error(`Пароль не длиннее ${PASSWORD_MAX_BYTES} байт в UTF-8 (bcrypt учитывает только их)`);
            err.code = 'INVALID_PASSWORD';
            throw err;
        }

        if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
            const err = new Error('Пароль должен содержать строчные и заглавные буквы, а также цифры');
            err.code = 'INVALID_PASSWORD';
            throw err;
        }
    }

    // SEC-11: equalize response latency with the unlocked wrong-password path
    // by paying the same bcrypt cost before throwing ACCOUNT_LOCKED. Result is
    // intentionally discarded — it never affects control flow. Shared by
    // _rejectLocked (counter-keyed reject) and authenticateUser's
    // authoritative users.account_locked_until check.
    async _timingEqualizerDelay() {
        try {
            await bcrypt.compare('infrasafe-timing-equalizer', DUMMY_BCRYPT_HASH);
        } catch (_) {
            // A failure in the dummy compare must not change the lockout outcome.
        }
    }

    // SEC-11: случайная добавка к окну блокировки — время разблокировки
    // нельзя предсказать и синхронизировать с ним распределённый перебор.
    _lockoutDurationMs() {
        return this.lockoutDuration + crypto.randomInt(LOCKOUT_JITTER_MAX_MS);
    }

    // [Q-11] Зарезервировать попытку входа ДО сверки пароля: счётчик источника,
    // затем общий тормоз. Раньше оба только читались, а промах записывался
    // после bcrypt, и параллельная пачка проходила проверку раньше, чем
    // фиксировался 5-й (50-й) промах. Теперь попытка, которой счётчик выдал
    // номер сверх порога, до bcrypt не доходит.
    //
    // Отбитая источником попытка в тормоз не идёт: иначе один запертый адрес
    // набивал бы общий счётчик. Отбитая тормозом — возвращает резервацию
    // источника: пароль не сверялся, и владелец, ждущий снятия тормоза, не
    // должен запереть свой адрес. Сбой между шагами оставляет резервацию
    // засчитанным промахом (fail-closed); успешный вход снимает счётчик
    // источника и возвращает свою резервацию тормоза [R-11].
    //
    // userId в модель НЕ передаётся: парольный промах не пишет
    // `users.account_locked_until` (см. шапку файла).
    async reserveLoginAttempt(sourceKey, brakeKey) {
        const source = await AccountLockout.reserveAttempt(sourceKey, this.maxLoginAttempts, this._lockoutDurationMs());
        if (source.failed_attempts > this.maxLoginAttempts) {
            return this._rejectLocked(sourceKey);
        }
        const brake = await AccountLockout.reserveAttempt(brakeKey, ACCOUNT_BRAKE_MAX_ATTEMPTS, this._lockoutDurationMs());
        if (brake.failed_attempts === ACCOUNT_BRAKE_MAX_ATTEMPTS) {
            this._reportBrakeTrip(brakeKey);
        }
        if (brake.failed_attempts > ACCOUNT_BRAKE_MAX_ATTEMPTS) {
            await AccountLockout.releaseAttempt(sourceKey, this.maxLoginAttempts);
            return this._rejectLocked(brakeKey);
        }
    }

    // [Q-14] Тормоз закрывает новые входы владельцу со всех адресов — это
    // надо видеть, а не узнавать от него. Ровно на резервации, поставившей
    // блокировку (номер == порогу); отбитые следом попытки не повторяют.
    // В лог — только user_id: логин (и его хэш) сюда не пишем.
    _reportBrakeTrip(brakeKey) {
        const uid = /^acct:uid:(\d+)$/.exec(brakeKey);
        logger.warn(`Общий тормоз входа сработал: ${ACCOUNT_BRAKE_MAX_ATTEMPTS} парольных промахов, ` +
            `новые входы приостановлены (${uid ? `user_id=${uid[1]}` : 'несуществующий логин'})`);
        metrics.incAuthAccountBrakeTripped();
    }

    // [1A-FU2-S-M1] Сообщение без времени разблокировки — оно только в логе.
    // SEC-11: фиктивный bcrypt выравнивает время с веткой неверного пароля.
    async _rejectLocked(key) {
        logger.warn(`Account lockout active for login_hash=${loginHash(key)}`);
        await this._timingEqualizerDelay();
        const error = new Error('Аккаунт временно заблокирован. Попробуйте позже.');
        error.code = 'ACCOUNT_LOCKED';
        throw error;
    }

    // Запись неудачной попытки входа (atomic UPSERT, survives restart / scale-out)
    // H-1: when `userId` is known, the model mirrors a fresh lock onto
    // `users.account_locked_until` in the SAME statement — that column (not
    // the `account_lockout` table) is what auth middleware actually enforces
    // on already-issued access tokens. Without this, a brute-force lockout
    // never revoked a still-valid JWT.
    async recordFailedAttempt(login, userId = null, maxAttempts = this.maxLoginAttempts) {
        const lockoutDuration = this._lockoutDurationMs();

        const result = await AccountLockout.recordFailedAttempt(
            login,
            maxAttempts,
            lockoutDuration,
            userId
        );
        const failedAttempts = result?.failed_attempts ?? 0;
        const lockedUntil = result?.locked_until ?? null;
        if (lockedUntil && failedAttempts >= maxAttempts) {
            logger.warn(
                `Аккаунт login_hash=${loginHash(login)}${userId != null ? ` user_id=${userId}` : ''} ` +
                'заблокирован из-за превышения лимита попыток входа'
            );
            if (userId != null) {
                // Invalidate findUserById's cache too, for any non-auth-decision
                // caller still reading through it (getUserForAuth is uncached).
                await cacheService.invalidate(`${this.cachePrefix}:user:${userId}`);
            }
        }
    }

    /**
     * [N-03] Промах второго фактора. Порог и длительность — те же, что у
     * пароля; на пороге блокировка зеркалится в `users.account_locked_until`
     * (userId передаётся), а его проверяют и вход, и verifyTempToken.
     *
     * Истёкшая блокировка сбрасывается внутри того же атомарного UPSERT
     * (`AccountLockout.recordFailedAttempt`): у ключа 2FA нет своего
     * checkAccountLockout на входе. Отдельный шаг «прочитать → очистить»
     * здесь был и отклонён ревью — между чтением и очисткой параллельный
     * промах успевал выставить свежую блокировку, и устаревшая очистка её
     * стирала.
     */
    async recordFailed2FA(userId) {
        await this.recordFailedAttempt(twoFaLockoutKey(userId), userId);
    }

    /**
     * [S-AUTH-6] Зарезервировать попытку ключа подключения 2FA для источника
     * ДО сверки (как reserveLoginAttempt): параллельная пачка не обгонит
     * счётчик. Запертый источник получает ENROLLMENT_TOKEN_INVALID — тот же
     * ответ, что неверный ключ. Учётную запись это не запирает.
     * @returns {Promise<string>} ключ счётчика — для releaseEnrollmentAttempt
     */
    async reserveEnrollmentAttempt(userId, clientIp) {
        const key = sourceLockoutKey(normalizeSource(clientIp), enrollmentSubject(userId));
        const r = await AccountLockout.reserveAttempt(key, this.maxLoginAttempts, this._lockoutDurationMs());
        if (r.failed_attempts > this.maxLoginAttempts) {
            logger.warn(`Ключ подключения 2FA: источник заперт для user_id=${userId}`);
            const error = new Error('Ключ подключения 2FA неверен или истёк');
            error.statusCode = 403;
            error.code = 'ENROLLMENT_TOKEN_INVALID';
            error.apiCode = 'ENROLLMENT_TOKEN_INVALID';
            throw error;
        }
        return key;
    }

    /** [S-AUTH-6] Вернуть резервацию: ключ сошёлся или до сверки не дошло. */
    async releaseEnrollmentAttempt(key) {
        await AccountLockout.releaseAttempt(key, this.maxLoginAttempts);
    }

    /**
     * [S-AUTH-6] Выдача ключа оператором — она же разблокировка: снимает
     * счётчик промахов 2FA учётной записи и счётчики ключа со всех источников.
     * (`users.account_locked_until` снимает сам User.setEnrollmentToken.)
     * @returns {Promise<{twoFaCounter:number, enrollmentSources:number}>} сколько
     *          строк снято — для отчёта CLI
     */
    async clearEnrollmentLocks(userId) {
        const twoFaCounter = await AccountLockout.clearAttempts(twoFaLockoutKey(userId));
        const enrollmentSources = await AccountLockout.clearSourceAttempts(enrollmentSubject(userId));
        return { twoFaCounter: twoFaCounter || 0, enrollmentSources: enrollmentSources || 0 };
    }

    /** [N-03] Второй фактор пройден — счётчик промахов 2FA снимается. */
    async clearFailed2FA(userId) {
        await AccountLockout.clearAttempts(twoFaLockoutKey(userId));
    }

    // Очистка неудачных попыток (после успешной аутентификации). Блокировку
    // учётной записи не снимает — см. AccountLockout.clearAttempts [R-05].
    async clearFailedAttempts(login) {
        await AccountLockout.clearAttempts(login);
    }

    // Обновление времени последнего входа
    async updateLastLogin(userId) {
        try {
            await User.updateLastLogin(userId);
        } catch (error) {
            logger.error(`Ошибка обновления времени последнего входа: ${error.message}`);
        }
    }

    // Добавление токена в черный список
    /**
     * @param {string} token
     * @param {'logout'|'temp-token'|'manual'} [reason] — зачем гасим. На отзыв
     *   семейства сессий влияет только 'rotation', который ставит сама ротация
     *   (см. refreshTokens); всё, что гасится здесь, семейство не трогает.
     */
    // [S-AUTH-7, аудит 05.11.2026] Отказ персистентного слоя больше не глотается.
    // L1 (кэш процесса) ставится всегда, но он пропадает на рестарте и не виден
    // другой реплике; раньше при упавшем INSERT в token_blacklist клиент получал
    // «Logout successful», а токен оставался валидным до истечения. Теперь
    // бросается BLACKLIST_PERSIST_FAILED — контроллер logout отвечает 500
    // «Logout incomplete», и клиент знает, что сессия могла остаться живой.
    // Мусорный/просроченный токен — по-прежнему тихий skip: гасить нечего.
    async blacklistToken(token, reason = 'manual') {
        const decoded = jwt.decode(token);
        if (!decoded || typeof decoded.exp !== 'number') {
            logger.warn('blacklistToken: invalid or malformed token, skip');
            return;
        }
        const expiry = decoded.exp * 1000; // Конвертируем в миллисекунды
        const ttl = Math.max(0, (expiry - Date.now()) / 1000); // TTL в секундах
        if (ttl <= 0) return;

        // L1 cache (in-memory) for fast lookups
        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const cacheKey = `${this.cachePrefix}:blacklist:${tokenHash}`;
        await cacheService.set(cacheKey, true, { ttl });

        // L2 persistent storage (database) survives restarts
        try {
            const expiresAt = new Date(expiry);
            await db.query(
                `INSERT INTO token_blacklist (token_hash, expires_at, reason)
                 VALUES ($1, $2, $3) ON CONFLICT (token_hash) DO NOTHING`,
                [tokenHash, expiresAt, reason]
            );
        } catch (dbError) {
            logger.error(`Ошибка сохранения токена в БД: ${dbError.message}`);
            const err = new Error('Token revocation was not persisted');
            err.code = 'BLACKLIST_PERSIST_FAILED';
            throw err;
        }
    }

    // Проверка, находится ли токен в черном списке
    // ARCH-102 / H-5: circuit breaker wraps DB lookup. In dev/test (or with the
    // AUTH_BLACKLIST_FAIL_OPEN=true operator override) a DB/breaker outage
    // still fails OPEN — availability-over-strict-security, matching the
    // original ARCH-102 trade-off and pinned by
    // tests/jest/unit/authServiceTest.test.js ("fail-OPEN on DB outage").
    // In production (the default), the same outage now fails CLOSED: it
    // throws BLACKLIST_UNAVAILABLE, which auth middleware maps to 503. Why
    // this changed: the 5-min L1 user-object cache (findUserById) can keep
    // serving a since-revoked user's data while the blacklist silently
    // fails open underneath it — that combined window is the actual exploit
    // surface, not the blacklist lookup in isolation.
    // [SEC-31] The in-memory L1 blacklist-hit cache remains single-replica
    // only; multi-replica correctness (shared L1 in Redis) is tracked under
    // B-003 — unaffected by this change.
    async isTokenBlacklisted(token) {
        try {
            const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
            const cacheKey = `${this.cachePrefix}:blacklist:${tokenHash}`;

            // L1: Check in-memory cache first (fast path)
            const cached = await cacheService.get(cacheKey);
            if (cached !== null) {
                return true;
            }

            // L2: Database with circuit breaker
            try {
                const isBlacklisted = await this.blacklistBreaker.execute(async () => {
                    const result = await db.query(
                        'SELECT 1 FROM token_blacklist WHERE token_hash = $1 AND expires_at > NOW()',
                        [tokenHash]
                    );
                    return result.rows.length > 0;
                });

                if (isBlacklisted) {
                    // Populate L1 cache for future lookups
                    const decoded = jwt.decode(token);
                    if (decoded && decoded.exp) {
                        const ttl = Math.max(0, (decoded.exp * 1000 - Date.now()) / 1000);
                        if (ttl > 0) {
                            await cacheService.set(cacheKey, true, { ttl });
                        }
                    }
                    return true;
                }
            } catch (breakerError) {
                return this._handleBlacklistUnavailable(breakerError);
            }

            return false;
        } catch (error) {
            // _handleBlacklistUnavailable may have already thrown
            // BLACKLIST_UNAVAILABLE from the inner catch above and propagated
            // here — don't re-wrap, just let it continue up to the middleware.
            if (error.code === 'BLACKLIST_UNAVAILABLE') {
                throw error;
            }
            return this._handleBlacklistUnavailable(error);
        }
    }

    // H-5: shared decision point for both isTokenBlacklisted catch blocks —
    // fail-open (return false) unless we are in production AND the operator
    // hasn't set the AUTH_BLACKLIST_FAIL_OPEN escape hatch, in which case
    // fail closed by throwing a typed error for the middleware to map to 503.
    _handleBlacklistUnavailable(error) {
        // [A-18] Через общий парсер: `=1` проходил валидацию и НЕ включал
        // клапан — оператор считал его открытым, а вход продолжал
        // закрываться всем подряд при отказе базы чёрного списка.
        const failOpenOverride = envFlags.isEnabled('AUTH_BLACKLIST_FAIL_OPEN');
        if (process.env.NODE_ENV === 'production' && !failOpenOverride) {
            logger.error(`Blacklist DB check unavailable in production — failing CLOSED: ${error.message}`);
            const unavailableError = new Error('Blacklist check unavailable');
            unavailableError.code = 'BLACKLIST_UNAVAILABLE';
            throw unavailableError;
        }
        logger.warn(`Blacklist DB check unavailable (fail-open): ${error.message}`);
        return false;
    }

    /**
     * [M-5] Проверка пароля во вторичных потоках аутентификации —
     * `/auth/disable-2fa` и `/auth/change-password`.
     *
     * Заменяет `verifyPasswordOnly` (SEC-105), который намеренно НЕ трогал
     * счётчик неудачных попыток. Из-за этого оба эндпоинта были оракулами
     * пароля без счётчика: тормозил только per-IP лимитер, а он снимается
     * сменой адреса. Предусловие — валидная сессия (оба маршрута под
     * default-deny JWT), поэтому это не путь входа с улицы; но именно там
     * подбор ценен: он превращает украденный токен в знание пароля.
     *
     * Исходный довод SEC-105 («промах не должен блокировать аккаунт») цену
     * ошибки оценивал несимметрично: самоблокировка на окно lockout против
     * бесплатного перебора. Решение обращено сознательно.
     *
     * [Q-15] Ключ счётчика — `reauth:uid:<id>`. Раньше им было голое имя
     * пользователя — «тот же, что у формы входа», но с аудита #12 вход
     * считает по `src:`/`acct:` и с этим ключом давно не совпадает, а имя
     * вида `acct:uid:1` писало бы в чужую строку. На пороге блокировка, как
     * и прежде, ставится на учётную запись целиком (`users.account_locked_until`)
     * — до этого пути без действующей сессии не дойти.
     *
     * @returns {Promise<{ok: true} | {ok: false, reason: 'no_user'|'bad_password'}>}
     * @throws {Error} code=ACCOUNT_LOCKED — аккаунт заблокирован сейчас.
     */
    async verifyReauthPassword(userId, password) {
        // Uncached: findUserById держит строку 5 минут и для решений об
        // аутентификации непригоден (H-1/H-2) — за это время блокировка
        // успела бы «не наступить».
        const user = await this.getUserForAuth(userId);
        if (!user || user.is_active === false) {
            return { ok: false, reason: 'no_user' };
        }

        // Блокировка учётной записи — та же, что проверяет authenticateUser.
        // Middleware её НЕ проверяет (S-AUTH-1: блокировка действует на вход,
        // а не на выданные сессии), поэтому эта проверка — единственная на
        // пути повторной проверки пароля.
        if (user.account_locked_until && new Date(user.account_locked_until).getTime() > Date.now()) {
            logger.warn(`Reauth отклонён: аккаунт user_id=${userId} заблокирован`);
            await this._timingEqualizerDelay();
            const error = new Error('Аккаунт временно заблокирован. Попробуйте позже.');
            error.code = 'ACCOUNT_LOCKED';
            throw error;
        }

        const hash = await User.getActivePasswordHash(userId);
        if (!hash) {
            return { ok: false, reason: 'no_user' };
        }

        const isValid = await bcrypt.compare(password, hash);
        if (!isValid) {
            await this.recordFailedAttempt(reauthLockoutKey(userId), userId);
            return { ok: false, reason: 'bad_password' };
        }

        await this.clearFailedAttempts(reauthLockoutKey(userId));
        return { ok: true };
    }

    // Очистка просроченных токенов из черного списка
    async cleanupExpiredTokens() {
        try {
            const result = await db.query('DELETE FROM token_blacklist WHERE expires_at < NOW()');
            if (result.rowCount > 0) {
                logger.info(`Очищено ${result.rowCount} просроченных токенов из черного списка`);
            }
        } catch (error) {
            logger.error(`Ошибка очистки просроченных токенов: ${error.message}`);
        }
    }
}

module.exports = new AuthService();
module.exports.TWO_FA_LOCKOUT_PREFIX = TWO_FA_LOCKOUT_PREFIX;