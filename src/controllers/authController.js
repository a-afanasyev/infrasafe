const jwt = require('jsonwebtoken');
const authService = require('../services/authService');
const totpService = require('../services/totpService');
const logger = require('../utils/logger');
// [P1-2] HttpOnly cookie helpers — emit alongside the existing body
// fields so the client transition can land in a follow-up PR.
const { setAuthCookies, setTempCookie, clearAuthCookies, extractAccessToken, extractRefreshToken } = require('../utils/authCookies');

// [S-INJ-1] Потолок длины пароля на входе (символы). См. комментарий в login.
const LOGIN_PASSWORD_MAX_LENGTH = 1024;

// [S-PERIM-4, аудит 05.11.2026] События аутентификации с IP и user-agent —
// единственное место, где они есть: сервис `req` не видит, а в nginx-логе
// нет пользователя. correlationId — явно: middleware кладёт его в req, в
// logger он сам не попадает. Логин — только хэшем (пользователи вставляют в
// это поле пароль).
const crypto = require('crypto');
const loginHash = (login) => crypto.createHash('sha256').update(String(login)).digest('hex').slice(0, 12);
const authEvent = (req, event, extra = {}) => {
    logger.info('auth', {
        event,
        ip: req.ip,
        ua: String(req.get?.('user-agent') || '').slice(0, 120),
        correlationId: req.correlationId,
        ...extra
    });
};

// Логин пользователя
const login = async (req, res, next) => {
    try {
        const { username, password } = req.body;

        // [S-AUTH-2в / S-INJ-1] Тип — строго строка: число уходило в
        // bcrypt.compare и давало 500 вместо 401 (оракул «логин существует»).
        // Верхняя граница на входе — символы, не байты bcrypt: уже выданные
        // длинные пароли должны продолжать работать, а здесь regex не
        // вызывается, так что 1024 — только защита от злоупотребления телом.
        if (typeof username !== 'string' || typeof password !== 'string'
            || !username || !password || password.length > LOGIN_PASSWORD_MAX_LENGTH) {
            return res.status(400).json({
                error: 'Username and password are required'
            });
        }

        // Аутентификация пользователя
        // req.ip — источник для счётчика промахов (блокируется он, а не учётная запись).
        const user = await authService.authenticateUser(username, password, req.ip);

        // Проверяем, нужна ли 2FA
        // [M-4] Промежуточный токен уезжает в HttpOnly-куку и БОЛЬШЕ НЕ
        // возвращается в теле: в теле он был читаем скриптом на странице —
        // ровно то, от чего access/refresh увели в P1-2.
        //
        // Старый закэшированный JS это переживает: он читает `data.tempToken`,
        // получает undefined, отправляет тело без него, а middleware берёт
        // токен из куки, которую браузер шлёт сам.
        if (user.totp_enabled) {
            setTempCookie(res, authService.generateTempToken(user));
            authEvent(req, 'password_ok_2fa_pending', { user_id: user.user_id });
            return res.json({
                success: true,
                requires2FA: true,
                message: 'Please enter your 2FA code'
            });
        }

        // Для админов без настроенного 2FA — принудительная настройка
        if (user.role === 'admin') {
            setTempCookie(res, authService.generateTempToken(user));
            authEvent(req, 'password_ok_2fa_setup_required', { user_id: user.user_id });
            return res.json({
                success: true,
                requires2FASetup: true,
                message: '2FA setup required for admin accounts'
            });
        }

        // Обычный пользователь без 2FA — стандартный JWT
        const tokens = authService.generateTokens(user);

        // [P1-2] HttpOnly cookies are the auth delivery mechanism.
        setAuthCookies(res, tokens);
        authEvent(req, 'login_success', { user_id: user.user_id });

        // [1A-FU2-S-M2] Tokens are NOT echoed in the response body —
        // the cookies above are the source of truth. Body-echoed tokens
        // were readable by injected scripts before garbage collection,
        // partially defeating the HttpOnly defence.
        res.json({
            success: true,
            message: 'Login successful',
            user: {
                id: user.user_id,
                username: user.username,
                role: user.role,
                last_login: user.last_login
            }
        });

    } catch (error) {
        // Обрабатываем специфичные ошибки сервиса
        if (error.code === 'INVALID_CREDENTIALS' || error.code === 'ACCOUNT_DISABLED' || error.code === 'ACCOUNT_LOCKED') {
            // [S-PERIM-4] Неудачный вход раньше не оставлял в логах ничего.
            authEvent(req, 'login_failed', { reason: error.code, login_hash: loginHash(req.body?.username) });
        }
        if (error.code === 'INVALID_CREDENTIALS') {
            return res.status(401).json({ error: error.message });
        }
        if (error.code === 'ACCOUNT_DISABLED') {
            return res.status(403).json({ error: error.message });
        }
        if (error.code === 'ACCOUNT_LOCKED') {
            // SEC-11: do NOT special-case locked accounts with HTTP 423 — that
            // status is a state oracle (locked vs not) an attacker can use to
            // time distributed spraying. Return the SAME 401 + generic message
            // as INVALID_CREDENTIALS so a locked account is indistinguishable
            // from a wrong password. Lockout detail is logged server-side in
            // authService._rejectLocked, never surfaced to the client.
            return res.status(401).json({ error: 'Неверное имя пользователя или пароль' });
        }

        logger.error(`Login error: ${error.message}`);
        next(error);
    }
};

// Регистрация нового пользователя
const register = async (req, res, next) => {
    try {
        const { username, email, password } = req.body;
        const role = 'user';

        if (!username || !password) {
            return res.status(400).json({
                error: 'Username and password are required'
            });
        }

        const newUser = await authService.registerUser({
            username,
            email,
            password,
            role
        });

        res.status(201).json({
            success: true,
            message: 'User registered successfully',
            user: newUser
        });

    } catch (error) {
        // Обрабатываем специфичные ошибки сервиса
        if (error.code === 'USER_EXISTS') {
            return res.status(409).json({ error: error.message });
        }
        // AUD-005: validation failures are client errors, not 500s.
        if (error.code === 'VALIDATION_ERROR' || error.code === 'INVALID_PASSWORD') {
            return res.status(400).json({ error: error.message });
        }

        logger.error(`Registration error: ${error.message}`);
        next(error);
    }
};

// Получение информации о текущем пользователе
const getProfile = async (req, res, next) => {
    try {
        const userId = req.user.user_id || req.user.userId; // Поддержка обеих версий

        const user = await authService.findUserById(userId);

        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        res.json({
            success: true,
            user: {
                id: user.user_id,
                username: user.username,
                email: user.email,
                role: user.role,
                created_at: user.created_at,
                last_login: user.last_login,
                is_active: user.is_active
            }
        });

    } catch (error) {
        logger.error(`Get profile error: ${error.message}`);
        next(error);
    }
};

// Выход из системы
const logout = async (req, res, next) => {
    try {
        // [P1-2] Read access token from Authorization header OR access_token
        // cookie. clearAuthCookies runs at the end regardless of the path
        // taken so the browser stops sending stale tokens on next request.
        // [S-AUTH-7] Тот же порядок источников, что у authenticateJWT
        // (кука первой): раньше logout брал заголовок первым, и при разных
        // токенах в куке и заголовке гасился не тот, которым аутентифицировались.
        const token = extractAccessToken(req);

        if (!token) {
            // Even without an access token we clear any orphan refresh
            // cookie so the client doesn't keep replaying it.
            clearAuthCookies(res);
            return res.status(400).json({ error: 'Token required' });
        }

        // [P1-V1] Blacklist the access token AND any refresh token the
        // client volunteers in the body. Without this, a stolen refresh
        // token survives the entire 7-day TTL post-logout.
        // [P1-2] extractRefreshToken also picks the value out of the
        // refresh_token cookie when the client didn't send one in the body.
        // Best-effort: refresh-token blacklist failure must not block logout.
        const refresh = extractRefreshToken(req);

        // [S-AUTH-7] Оба отзыва идут до конца; результат собирается, а не
        // решается первым же исключением: даже если access не персистировался,
        // refresh всё равно гасим.
        const failures = [];
        try {
            await authService.logout(token);
        } catch (accessErr) {
            if (accessErr.code !== 'BLACKLIST_PERSIST_FAILED') throw accessErr;
            failures.push('access');
        }

        if (refresh) {
            // [Sprint 0.1 / HIGH-3] Verify the refresh token belongs to the
            // authenticated user before blacklisting. Without this, any
            // authenticated user can pass an arbitrary refresh token and
            // force-blacklist it — a DoS against other users' sessions.
            // jwt.decode is non-throwing; mismatch results in a skipped
            // blacklist (logged) rather than an error response, preserving
            // the best-effort contract.
            let ownsRefresh = true;
            try {
                const decoded = jwt.decode(refresh);
                const decodedSub = decoded?.sub ?? decoded?.user_id;
                const actorId = req.user?.user_id ?? req.user?.id;
                if (decodedSub != null && actorId != null && String(decodedSub) !== String(actorId)) {
                    ownsRefresh = false;
                    logger.warn(
                        `logout: refresh token sub mismatch — skipping blacklist ` +
                        `(decoded.sub=${decodedSub}, actor=${actorId})`
                    );
                }
            } catch (decodeErr) {
                // Malformed token — let blacklistToken decide whether to accept it
                logger.warn(`logout: refresh token decode failed: ${decodeErr.message}`);
            }

            if (ownsRefresh) {
                try {
                    await authService.blacklistToken(refresh, 'logout');
                } catch (refreshErr) {
                    logger.warn(`logout: refresh token blacklist failed: ${refreshErr.message}`);
                    failures.push('refresh');
                }
            }
        }

        // [P1-2] Clear both HttpOnly cookies. Browser sends a matching
        // Set-Cookie with Max-Age=0 → cookies removed immediately.
        // [S-AUTH-7] Куки чистим в любом случае — но если отзыв не
        // персистировался, честно отвечаем 500: токен мог остаться валидным
        // до истечения (после рестарта или на другой реплике).
        clearAuthCookies(res);
        authEvent(req, 'logout', { user_id: req.user?.user_id ?? req.user?.id, failures: failures.length ? failures : undefined });

        if (failures.length > 0) {
            return res.status(500).json({
                success: false,
                error: 'Logout incomplete: token revocation was not persisted',
                failed: failures
            });
        }

        res.json({
            success: true,
            message: 'Logout successful'
        });

    } catch (error) {
        logger.error(`Logout error: ${error.message}`);
        next(error);
    }
};

// Обновление токена
const refreshToken = async (req, res, next) => {
    try {
        // [P1-2] Accept refresh token from cookie OR body.
        const refresh = extractRefreshToken(req);

        if (!refresh) {
            return res.status(400).json({ error: 'Refresh token required' });
        }

        const tokens = await authService.refreshToken(refresh);

        // [P1-2] Rotate cookies as part of the refresh — the new access
        // token and (rotated) refresh token become the active cookies.
        setAuthCookies(res, tokens);
        authEvent(req, 'refresh', { user_id: req.user?.user_id ?? req.user?.id });

        // [1A-FU2-S-M2] No token spread — cookies are the only delivery.
        res.json({
            success: true,
            message: 'Token refreshed successfully'
        });

    } catch (error) {
        // M-6: TOKEN_REUSE (a refresh token replayed after rotation) is a
        // client-error condition, not a server fault — was previously falling
        // through to next(error) and surfacing as a 500.
        if (error.code === 'INVALID_REFRESH_TOKEN' || error.code === 'USER_NOT_FOUND' || error.code === 'TOKEN_REUSE') {
            authEvent(req, 'refresh_failed', { reason: error.code });
            return res.status(401).json({ error: error.message });
        }

        logger.error(`Refresh token error: ${error.message}`);
        next(error);
    }
};

// [M-6] Выйти на всех устройствах.
//
// Ставит рубеж `sessions_revoked_at`, раньше которого любой выданный токен
// считается протухшим. Действует на все три ветки middleware, на refresh и на
// 2FA-temp-token'ы — они все уже спрашивают один и тот же `_isIssuedBeforeCutoff`.
//
// Текущая сессия тоже умирает: «выйти на всех устройствах» включает и это,
// иначе пользователь, у которого угнали токен, не знал бы наверняка, что
// именно осталось живым. Поэтому чистим и куки.
const revokeSessions = async (req, res, next) => {
    try {
        const userId = req.user.user_id || req.user.userId;

        await authService.revokeAllSessions(userId, 'user-request');
        clearAuthCookies(res);

        res.json({
            success: true,
            message: 'Все сессии завершены. Войдите заново.'
        });
    } catch (error) {
        logger.error(`Revoke sessions error: ${error.message}`);
        next(error);
    }
};

// Смена пароля
const changePassword = async (req, res, next) => {
    try {
        const userId = req.user.user_id || req.user.userId;
        const { currentPassword, newPassword } = req.body;

        // [Q-16] Тип — строго строка: число или массив уходили в
        // bcrypt.compare и давали 500 (тот же класс, что S-AUTH-2в на входе).
        if (typeof currentPassword !== 'string' || typeof newPassword !== 'string'
            || !currentPassword || !newPassword) {
            return res.status(400).json({
                error: 'Current password and new password are required'
            });
        }

        await authService.changePassword(userId, currentPassword, newPassword);

        res.json({
            success: true,
            message: 'Password changed successfully'
        });

    } catch (error) {
        if (error.code === 'USER_NOT_FOUND') {
            return res.status(404).json({ error: error.message });
        }
        if (error.code === 'INVALID_CURRENT_PASSWORD') {
            return res.status(400).json({ error: error.message });
        }
        if (error.code === 'ACCOUNT_LOCKED') {
            // [M-5] Неотличимо от неверного текущего пароля — см. пояснение
            // в disable2FA ниже и SEC-11 на пути входа.
            return res.status(400).json({ error: 'Неверный текущий пароль' });
        }
        if (error.code === 'INVALID_PASSWORD') {
            return res.status(400).json({ error: error.message });
        }

        logger.error(`Change password error: ${error.message}`);
        next(error);
    }
};

// Верификация 2FA кода (второй шаг логина)
const verify2FA = async (req, res, next) => {
    try {
        const { code } = req.body;
        const user = req.tempUser; // set by authenticateTempToken

        if (!code) {
            return res.status(400).json({ error: '2FA code is required' });
        }

        // [U-14] Попытка резервируется ДО сверки: иначе параллельный залп
        // сверялся весь, прежде чем пятый промах ставил блокировку.
        let reservation;
        try {
            reservation = await authService.reserve2FAAttempt(user.user_id);
        } catch (lockError) {
            if (lockError.code !== 'ACCOUNT_LOCKED') throw lockError;
            authEvent(req, 'twofa_failed', { user_id: user.user_id });
            return res.status(401).json({ error: 'Invalid 2FA code' });
        }

        let result;
        try {
            result = await totpService.verifyCode(user.user_id, code);
        } catch (verifyError) {
            // Сверка не состоялась — это не промах. Исходная ошибка важнее сбоя возврата.
            await authService.release2FAAttempt(user.user_id).catch((e) => {
                logger.error(`verify2FA: попытка 2FA для user_id=${user.user_id} не возвращена: ${e.message}`);
            });
            throw verifyError;
        }

        if (!result.valid) {
            // [N-03] Промах считается на АККАУНТ: без этого ограничителем был
            // лишь лимит на IP, а каждый вход с верным паролем выдаёт свежий
            // temp-токен. Сбой записи не отменяет отказ — код всё равно неверен,
            // — но и не молчит: счётчик, который перестал считать, надо видеть.
            try {
                await authService.recordFailed2FA(user.user_id, reservation);
            } catch (lockoutError) {
                logger.error(`verify2FA: промах 2FA для user_id=${user.user_id} не записан: ${lockoutError.message}`);
            }
            authEvent(req, 'twofa_failed', { user_id: user.user_id });
            return res.status(401).json({ error: 'Invalid 2FA code' });
        }

        // [N-03] Второй фактор пройден — счётчик его промахов снимается.
        try {
            await authService.clearFailed2FA(user.user_id);
        } catch (lockoutError) {
            logger.error(`verify2FA: счётчик 2FA для user_id=${user.user_id} не снят: ${lockoutError.message}`);
        }

        // SEC-101: blacklist tempToken so it cannot be reused
        if (req.tempToken) {
            await authService.blacklistToken(req.tempToken, 'temp-token');
        }

        // Генерация полных токенов
        const tokens = authService.generateTokens(user);

        // [P1-2] HttpOnly cookies are the auth delivery mechanism.
        setAuthCookies(res, tokens);
        authEvent(req, 'login_success', { user_id: user.user_id, method: result.method || 'totp' });

        // [1A-FU2-S-M2] No token spread — cookies only.
        res.json({
            success: true,
            message: result.method === 'recovery'
                ? 'Login successful (recovery code used)'
                : 'Login successful',
            user: {
                id: user.user_id,
                username: user.username,
                role: user.role
            }
        });
    } catch (error) {
        logger.error(`Verify 2FA error: ${error.message}`);
        next(error);
    }
};

// [S-AUTH-6] Сверка ключа подключения 2FA идёт под резервацией попытки для
// ИСТОЧНИКА (req.ip): неверный, истёкший или погашенный ключ оставляет её
// промахом, пятый запирает этот источник — не учётную запись. Любой другой
// исход (ключ сошёлся, 2FA уже включена — двойной клик, неверный TOTP-код)
// резервацию возвращает. Без ключа в теле считать нечего: сервис ответит 400.
const releaseEnrollmentQuietly = async (key, userId) => {
    try {
        await authService.releaseEnrollmentAttempt(key);
    } catch (lockoutError) {
        logger.error(`2FA enrollment: резервация user_id=${userId} не возвращена: ${lockoutError.message}`);
    }
};

const withEnrollmentAttempt = async (req, run) => {
    const token = req.body?.enrollmentToken;
    if (typeof token !== 'string' || !token.trim()) return run();
    const userId = req.tempUser.user_id;
    const key = await authService.reserveEnrollmentAttempt(userId, req.ip);
    try {
        const result = await run();
        await releaseEnrollmentQuietly(key, userId);
        return result;
    } catch (error) {
        if (error.code === 'ENROLLMENT_TOKEN_INVALID') {
            authEvent(req, 'twofa_enrollment_failed', { user_id: userId });
        } else {
            await releaseEnrollmentQuietly(key, userId);
        }
        throw error;
    }
};

// Настройка 2FA (получение QR-кода)
const setup2FA = async (req, res, next) => {
    try {
        const user = req.tempUser;

        const setup = await withEnrollmentAttempt(req,
            () => totpService.generateSetup(user.user_id, user.username, req.body?.enrollmentToken));

        // NOTE: do NOT blacklist tempToken here — setup2FA is not terminal.
        // The same tempToken must remain valid for the subsequent confirm2FA call.
        // Blacklisting happens in confirm2FA and verify2FA (terminal operations).

        // [M-4-contract] Коды восстановления здесь не отдаются: единственная
        // точка выдачи — confirm-2fa, когда 2FA действительно включилась.
        res.json({
            success: true,
            qrCodeUrl: setup.qrCodeUrl,
            secret: setup.secret,
            message: 'Scan QR code with your authenticator app, then confirm with a code'
        });
    } catch (error) {
        logger.error(`Setup 2FA error: ${error.message}`);
        next(error);
    }
};

// Подтверждение настройки 2FA
const confirm2FA = async (req, res, next) => {
    try {
        const { code } = req.body;
        const user = req.tempUser;

        if (!code) {
            return res.status(400).json({ error: 'TOTP code is required to confirm setup' });
        }

        // [M-4] Коды восстановления выдаются ЗДЕСЬ, а не на шаге setup: только
        // сейчас человек доказал, что аутентификатор у него в руках, и только
        // сейчас 2FA действительно включена. На setup они показывались до
        // подтверждения и, поскольку generateSetup идемпотентен, повторялись
        // при каждом обновлении страницы.
        const recoveryCodes = await withEnrollmentAttempt(req,
            () => totpService.confirmSetup(user.user_id, code, req.body?.enrollmentToken));

        // SEC-101: blacklist tempToken so it cannot be reused
        if (req.tempToken) {
            await authService.blacklistToken(req.tempToken, 'temp-token');
        }

        // 2FA активирована — выдаём полные токены
        const tokens = authService.generateTokens(user);

        // [P1-2] HttpOnly cookies are the auth delivery mechanism.
        // [M-4] Он же снимает временную куку 2FA.
        setAuthCookies(res, tokens);

        // [1A-FU2-S-M2] No token spread — cookies only. Коды восстановления —
        // исключение по природе: их обязан прочитать человек, в HttpOnly-куке
        // они бессмысленны. Показываются ровно один раз.
        res.json({
            success: true,
            message: '2FA enabled successfully',
            recoveryCodes,
            user: {
                id: user.user_id,
                username: user.username,
                role: user.role
            }
        });
    } catch (error) {
        if (error.message === 'Invalid TOTP code') {
            return res.status(400).json({ error: error.message });
        }
        logger.error(`Confirm 2FA error: ${error.message}`);
        next(error);
    }
};

// Отключение 2FA (только non-admin, требует пароль)
const disable2FA = async (req, res, next) => {
    try {
        const userId = req.user.user_id || req.user.userId;
        const { password } = req.body;

        // [Q-16] Нестроковый пароль — 400 до bcrypt.compare (иначе 500).
        if (typeof password !== 'string' || !password) {
            return res.status(400).json({ error: 'Password is required to disable 2FA' });
        }

        // [M-5] Промах здесь считается в блокировке аккаунта — раньше не
        // считался, и эндпоинт был оракулом пароля без счётчика.
        const verdict = await authService.verifyReauthPassword(userId, password);
        if (!verdict.ok) {
            return res.status(401).json({ error: 'Invalid password' });
        }

        await totpService.disable(userId);

        res.json({
            success: true,
            message: '2FA disabled successfully'
        });
    } catch (error) {
        if (error.message === 'Admins cannot disable 2FA') {
            return res.status(403).json({ error: error.message });
        }
        if (error.code === 'ACCOUNT_LOCKED') {
            // [M-5] Тот же ответ, что и на неверный пароль. По той же причине,
            // что и на входе (SEC-11): отдельный статус для блокировки — это
            // оракул состояния, по которому подбор можно ставить на паузу и
            // возобновлять. Настоящая причина остаётся в серверном логе.
            return res.status(401).json({ error: 'Invalid password' });
        }
        logger.error(`Disable 2FA error: ${error.message}`);
        next(error);
    }
};

module.exports = {
    login,
    register,
    getProfile,
    logout,
    revokeSessions,
    refreshToken,
    changePassword,
    verify2FA,
    setup2FA,
    confirm2FA,
    disable2FA
};