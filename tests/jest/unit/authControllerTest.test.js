jest.mock('../../../src/services/authService', () => ({
    authenticateUser: jest.fn(),
    generateTokens: jest.fn(),
    generateTempToken: jest.fn(),
    registerUser: jest.fn(),
    findUserById: jest.fn(),
    logout: jest.fn(),
    refreshToken: jest.fn(),
    changePassword: jest.fn(),
    verifyReauthPassword: jest.fn(),
    // [P1-V1] logout now best-effort blacklists the refresh token too
    blacklistToken: jest.fn(),
    release2FAAttempt: jest.fn().mockResolvedValue(undefined),
    reserve2FAAttempt: jest.fn(),
    recordFailed2FA: jest.fn(),
    clearFailed2FA: jest.fn(),
    reserveEnrollmentAttempt: jest.fn(),
    releaseEnrollmentAttempt: jest.fn()
}));

jest.mock('../../../src/services/totpService', () => ({
    verifyCode: jest.fn(),
    generateSetup: jest.fn(),
    confirmSetup: jest.fn(),
    disable: jest.fn()
}));

jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
}));

jest.mock('../../../src/utils/helpers', () => ({
    createError: jest.fn((msg, code) => {
        const err = new Error(msg);
        err.statusCode = code;
        return err;
    })
}));

const authController = require('../../../src/controllers/authController');
const authService = require('../../../src/services/authService');
const totpService = require('../../../src/services/totpService');

describe('AuthController', () => {
    let req, res, next;

    beforeEach(() => {
        req = {
            body: {},
            headers: {},
            // [P1-2] cookies populated by cookie-parser in the real app;
            // mocked here as an empty object so extractAccessToken /
            // extractRefreshToken don't blow up on `req.cookies` access.
            cookies: {},
            user: { user_id: 1, userId: 1 }
        };
        res = {
            json: jest.fn(),
            status: jest.fn().mockReturnThis(),
            // [P1-2] Cookie helpers stubbed — controllers call res.cookie
            // on token-emitting endpoints and res.clearCookie on logout.
            cookie: jest.fn(),
            clearCookie: jest.fn()
        };
        next = jest.fn();
        jest.clearAllMocks();
    });

    describe('login', () => {
        test('returns 400 when username is missing', async () => {
            req.body = { password: 'pass' };
            await authController.login(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: expect.any(String) })
            );
        });

        test('returns 400 when password is missing', async () => {
            req.body = { username: 'user' };
            await authController.login(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('returns tokens for non-admin user without 2FA', async () => {
            req.body = { username: 'testuser', password: 'StrongPass1' };
            const mockUser = {
                user_id: 2,
                username: 'testuser',
                role: 'user',
                last_login: '2025-01-01',
                totp_enabled: false
            };
            const mockTokens = {
                accessToken: 'access-token',
                refreshToken: 'refresh-token',
                tokenType: 'Bearer',
                expiresIn: '24h'
            };

            authService.authenticateUser.mockResolvedValue(mockUser);
            authService.generateTokens.mockReturnValue(mockTokens);

            await authController.login(req, res, next);

            // [1A-FU2-S-M2] Tokens are NOT echoed in the response body;
            // cookies are the sole delivery mechanism. Success is signalled
            // via `success: true` only.
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    message: 'Login successful'
                })
            );
            // Defence: confirm tokens really aren't leaking into the body.
            const responseBody = res.json.mock.calls[0][0];
            expect(responseBody.accessToken).toBeUndefined();
            expect(responseBody.refreshToken).toBeUndefined();
        });

        test('returns requires2FASetup for admin without 2FA', async () => {
            req.body = { username: 'admin', password: 'admin123' };
            authService.authenticateUser.mockResolvedValue({
                user_id: 1, username: 'admin', role: 'admin', totp_enabled: false
            });
            authService.generateTempToken.mockReturnValue('temp-token');

            await authController.login(req, res, next);

            // [M-4] Токен теперь ТОЛЬКО в HttpOnly-куке. Проверяем и то, что
            // он выставлен, и то, что в теле его больше нет — второе важнее:
            // именно наличие в теле делало его читаемым скриптом.
            expect(res.cookie).toHaveBeenCalledWith(
                'temp_token', 'temp-token', expect.objectContaining({ httpOnly: true })
            );
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ requires2FASetup: true })
            );
            expect(res.json.mock.calls[0][0].tempToken).toBeUndefined();
        });

        // [S-AUTH-2в] Число вместо строки уходило в bcrypt.compare и давало 500
        // для существующего логина против 401 для несуществующего — оракул.
        test('[S-AUTH-2в] non-string password → 400, service is not called', async () => {
            req.body = { username: 'admin', password: 123 };

            await authController.login(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(authService.authenticateUser).not.toHaveBeenCalled();
        });

        test('[S-AUTH-2в] non-string username → 400', async () => {
            req.body = { username: ['admin'], password: 'admin123' };

            await authController.login(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(authService.authenticateUser).not.toHaveBeenCalled();
        });

        // [S-INJ-1] Потолок на входе — защита от тела на мегабайт; существующие
        // длинные пароли (до 1024 символов) по-прежнему проходят в сервис.
        test('[S-INJ-1] password longer than 1024 chars → 400, 1024 passes through', async () => {
            req.body = { username: 'admin', password: 'a'.repeat(1025) };
            await authController.login(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(authService.authenticateUser).not.toHaveBeenCalled();

            res.status.mockClear();
            authService.authenticateUser.mockResolvedValue({
                user_id: 1, username: 'admin', role: 'user', totp_enabled: false
            });
            authService.generateTokens.mockReturnValue({ accessToken: 'a', refreshToken: 'r' });
            req.body = { username: 'admin', password: 'a'.repeat(1024) };
            await authController.login(req, res, next);
            expect(authService.authenticateUser).toHaveBeenCalledWith('admin', 'a'.repeat(1024), undefined);
        });

        // [аудит #12, п. 9] Счётчик промахов ключуется источником — контроллер
        // обязан передать сервису req.ip, иначе все входы сольются в «unknown».
        test('passes req.ip to the service as the lockout source', async () => {
            authService.authenticateUser.mockResolvedValue({
                user_id: 1, username: 'admin', role: 'user', totp_enabled: false
            });
            authService.generateTokens.mockReturnValue({ accessToken: 'a', refreshToken: 'r' });
            req.ip = '203.0.113.9';
            req.body = { username: 'admin', password: 'StrongPass1' };

            await authController.login(req, res, next);

            expect(authService.authenticateUser).toHaveBeenCalledWith('admin', 'StrongPass1', '203.0.113.9');
        });

        // [S-PERIM-4] Неудачный и удачный вход оставляют событие с IP и
        // хэшем логина — раньше неудачный вход в логах не отражался вовсе.
        test('[S-PERIM-4] failed login logs an auth event with ip and login_hash (no raw login)', async () => {
            const logger = require('../../../src/utils/logger');
            req.body = { username: 'admin', password: 'wrong' };
            req.ip = '203.0.113.9';
            req.correlationId = 'cid-9';
            const err = new Error('Неверное имя пользователя или пароль');
            err.code = 'INVALID_CREDENTIALS';
            authService.authenticateUser.mockRejectedValue(err);

            await authController.login(req, res, next);

            const ev = logger.info.mock.calls.find(([m]) => m === 'auth');
            expect(ev).toBeDefined();
            expect(ev[1]).toEqual(expect.objectContaining({
                event: 'login_failed', reason: 'INVALID_CREDENTIALS', ip: '203.0.113.9', correlationId: 'cid-9'
            }));
            expect(ev[1].login_hash).toMatch(/^[0-9a-f]{12}$/);
            expect(JSON.stringify(ev[1])).not.toContain('"admin"');
        });

        test('[S-PERIM-4] successful login logs login_success with user_id', async () => {
            const logger = require('../../../src/utils/logger');
            req.body = { username: 'u', password: 'p' };
            authService.authenticateUser.mockResolvedValue({ user_id: 5, username: 'u', role: 'user', totp_enabled: false });
            authService.generateTokens.mockReturnValue({ accessToken: 'a', refreshToken: 'r' });

            await authController.login(req, res, next);

            expect(logger.info).toHaveBeenCalledWith('auth', expect.objectContaining({ event: 'login_success', user_id: 5 }));
        });

        test('returns requires2FA for user with 2FA enabled', async () => {
            req.body = { username: 'admin', password: 'admin123' };
            authService.authenticateUser.mockResolvedValue({
                user_id: 1, username: 'admin', role: 'admin', totp_enabled: true
            });
            authService.generateTempToken.mockReturnValue('temp-token-2fa');

            await authController.login(req, res, next);

            expect(res.cookie).toHaveBeenCalledWith(
                'temp_token', 'temp-token-2fa', expect.objectContaining({ httpOnly: true })
            );
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ requires2FA: true })
            );
            expect(res.json.mock.calls[0][0].tempToken).toBeUndefined();
        });

        test('returns 401 for INVALID_CREDENTIALS error', async () => {
            req.body = { username: 'admin', password: 'wrong' };
            const error = new Error('Bad credentials');
            error.code = 'INVALID_CREDENTIALS';
            authService.authenticateUser.mockRejectedValue(error);

            await authController.login(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
        });

        test('returns 403 for ACCOUNT_DISABLED error', async () => {
            req.body = { username: 'disabled', password: 'pass' };
            const error = new Error('Account disabled');
            error.code = 'ACCOUNT_DISABLED';
            authService.authenticateUser.mockRejectedValue(error);

            await authController.login(req, res, next);

            expect(res.status).toHaveBeenCalledWith(403);
        });

        // SEC-11: locked accounts must return 401 (not the 423 state oracle)
        // with the SAME generic credentials message — no enumeration / no
        // "you are locked" signal that an attacker can use to time spraying.
        test('returns 401 (not 423) with generic message for ACCOUNT_LOCKED error', async () => {
            req.body = { username: 'locked', password: 'pass' };
            const error = new Error('Аккаунт временно заблокирован. Попробуйте позже.');
            error.code = 'ACCOUNT_LOCKED';
            authService.authenticateUser.mockRejectedValue(error);

            await authController.login(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.status).not.toHaveBeenCalledWith(423);
            // Generic credentials message — must NOT leak the lockout state
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'Неверное имя пользователя или пароль' })
            );
        });

        test('calls next with error for unexpected errors', async () => {
            req.body = { username: 'admin', password: 'pass' };
            const error = new Error('Unexpected');
            authService.authenticateUser.mockRejectedValue(error);

            await authController.login(req, res, next);

            expect(next).toHaveBeenCalledWith(error);
        });
    });

    describe('register', () => {
        test('returns 400 when username is missing', async () => {
            req.body = { password: 'pass' };
            await authController.register(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('returns 400 when password is missing', async () => {
            req.body = { username: 'user' };
            await authController.register(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('returns 201 on successful registration', async () => {
            req.body = {
                username: 'newuser',
                email: 'new@test.com',
                password: 'StrongPass1'
            };
            const mockUser = {
                user_id: 5,
                username: 'newuser',
                email: 'new@test.com',
                role: 'user'
            };
            authService.registerUser.mockResolvedValue(mockUser);

            await authController.register(req, res, next);

            expect(res.status).toHaveBeenCalledWith(201);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    message: 'User registered successfully',
                    user: mockUser
                })
            );
        });

        test('returns 409 for USER_EXISTS error', async () => {
            req.body = { username: 'existing', email: 'e@t.com', password: 'StrongPass1' };
            const error = new Error('User exists');
            error.code = 'USER_EXISTS';
            authService.registerUser.mockRejectedValue(error);

            await authController.register(req, res, next);

            expect(res.status).toHaveBeenCalledWith(409);
        });

        // AUD-005: validation failures from the service map to 400, not 500.
        test('returns 400 for VALIDATION_ERROR', async () => {
            req.body = { username: 'ab', email: 'e@t.com', password: 'StrongPass1' };
            const error = new Error('Имя пользователя должно содержать минимум 3 символа');
            error.code = 'VALIDATION_ERROR';
            authService.registerUser.mockRejectedValue(error);

            await authController.register(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(next).not.toHaveBeenCalled();
        });

        test('returns 400 for INVALID_PASSWORD', async () => {
            req.body = { username: 'gooduser', email: 'e@t.com', password: 'short' };
            const error = new Error('Пароль должен содержать минимум 8 символов');
            error.code = 'INVALID_PASSWORD';
            authService.registerUser.mockRejectedValue(error);

            await authController.register(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(next).not.toHaveBeenCalled();
        });

        test('calls next for unexpected errors', async () => {
            req.body = { username: 'user', email: 'u@t.com', password: 'StrongPass1' };
            const error = new Error('Unexpected');
            authService.registerUser.mockRejectedValue(error);

            await authController.register(req, res, next);

            expect(next).toHaveBeenCalledWith(error);
        });
    });

    describe('getProfile', () => {
        test('returns user profile successfully', async () => {
            const mockUser = {
                user_id: 1,
                username: 'admin',
                email: 'admin@test.com',
                role: 'admin',
                created_at: '2025-01-01',
                last_login: '2025-01-15',
                is_active: true
            };
            authService.findUserById.mockResolvedValue(mockUser);

            await authController.getProfile(req, res, next);

            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    user: expect.objectContaining({
                        id: 1,
                        username: 'admin',
                        email: 'admin@test.com'
                    })
                })
            );
        });

        test('returns 404 when user not found', async () => {
            authService.findUserById.mockResolvedValue(null);

            await authController.getProfile(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'User not found' })
            );
        });

        test('calls next on error', async () => {
            authService.findUserById.mockRejectedValue(new Error('DB error'));

            await authController.getProfile(req, res, next);

            expect(next).toHaveBeenCalled();
        });

        test('supports userId from req.user.userId', async () => {
            req.user = { userId: 42 };
            authService.findUserById.mockResolvedValue({
                user_id: 42, username: 'test', email: 'test@t.com',
                role: 'user', created_at: '2025-01-01', is_active: true
            });

            await authController.getProfile(req, res, next);

            expect(authService.findUserById).toHaveBeenCalledWith(42);
        });
    });

    describe('logout', () => {
        test('returns 400 when no token in headers', async () => {
            req.headers = {};
            await authController.logout(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'Token required' })
            );
        });

        test('returns success on successful logout', async () => {
            req.headers = { authorization: 'Bearer some-token-123' };
            authService.logout.mockResolvedValue({ message: 'OK' });

            await authController.logout(req, res, next);

            expect(authService.logout).toHaveBeenCalledWith('some-token-123');
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    message: 'Logout successful'
                })
            );
        });

        test('calls next on error', async () => {
            req.headers = { authorization: 'Bearer token' };
            authService.logout.mockRejectedValue(new Error('fail'));

            await authController.logout(req, res, next);

            expect(next).toHaveBeenCalled();
        });

        // [P1-V1] Refresh-token blacklist on logout
        test('blacklists refresh token when client sends it in body', async () => {
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: 'refresh-tok' };
            authService.logout.mockResolvedValue({ message: 'OK' });
            authService.blacklistToken.mockResolvedValue(undefined);

            await authController.logout(req, res, next);

            expect(authService.logout).toHaveBeenCalledWith('access-tok');
            // [A-02] Причина обязательна: по ней сервис отличает выход от
            // реплея украденного токена. Без неё логаут читался бы как кража и
            // отзывал сессии на всех устройствах (миграция 044).
            expect(authService.blacklistToken).toHaveBeenCalledWith('refresh-tok', 'logout');
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ success: true })
            );
        });

        test('does NOT call blacklistToken when refreshToken is absent', async () => {
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = {};
            authService.logout.mockResolvedValue({ message: 'OK' });

            await authController.logout(req, res, next);

            expect(authService.logout).toHaveBeenCalledWith('access-tok');
            expect(authService.blacklistToken).not.toHaveBeenCalled();
        });

        // [S-AUTH-7] Раньше отказ записи в blacklist глотался на двух уровнях, и
        // клиент получал «Logout successful» при живом токене. Теперь оба отзыва
        // доходят до конца, куки чистятся, но ответ — 500 «Logout incomplete».
        test('[S-AUTH-7] refresh blacklist failure → cookies cleared, 500 Logout incomplete', async () => {
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: 'refresh-tok' };
            authService.logout.mockResolvedValue({ message: 'OK' });
            authService.blacklistToken.mockRejectedValue(Object.assign(new Error('db down'), { code: 'BLACKLIST_PERSIST_FAILED' }));

            await authController.logout(req, res, next);

            expect(authService.logout).toHaveBeenCalledWith('access-tok');
            expect(authService.blacklistToken).toHaveBeenCalledWith('refresh-tok', 'logout');
            expect(res.clearCookie).toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, failed: ['refresh'] }));
            expect(next).not.toHaveBeenCalled();
        });

        test('[S-AUTH-7] access blacklist persist failure still revokes refresh and answers 500', async () => {
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: 'refresh-tok' };
            authService.logout.mockRejectedValue(Object.assign(new Error('db down'), { code: 'BLACKLIST_PERSIST_FAILED' }));
            authService.blacklistToken.mockResolvedValue(undefined);

            await authController.logout(req, res, next);

            expect(authService.blacklistToken).toHaveBeenCalledWith('refresh-tok', 'logout');
            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ failed: ['access'] }));
        });

        test('[S-AUTH-7] when cookie and header carry different tokens, the COOKIE one is revoked (same as authenticateJWT)', async () => {
            req.headers = { authorization: 'Bearer header-tok' };
            req.cookies = { access_token: 'cookie-tok' };
            authService.logout.mockResolvedValue({ message: 'OK' });

            await authController.logout(req, res, next);

            expect(authService.logout).toHaveBeenCalledWith('cookie-tok');
        });

        test('ignores non-string refreshToken value (defensive)', async () => {
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: { malicious: 'object' } };
            authService.logout.mockResolvedValue({ message: 'OK' });

            await authController.logout(req, res, next);

            expect(authService.blacklistToken).not.toHaveBeenCalled();
        });

        // [Sprint 0.1 / HIGH-3] sub-claim ownership check on refresh blacklist
        test('blacklists refresh token when sub matches authenticated user', async () => {
            const jwt = require('jsonwebtoken');
            // Sign a JWT with sub=1 matching req.user.user_id=1 (set in beforeEach)
            const refresh = jwt.sign({ sub: 1 }, 'test-secret');
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: refresh };
            authService.logout.mockResolvedValue({ message: 'OK' });
            authService.blacklistToken.mockResolvedValue(undefined);

            await authController.logout(req, res, next);

            expect(authService.blacklistToken).toHaveBeenCalledWith(refresh, 'logout');
        });

        test('does NOT blacklist refresh token when sub mismatches actor (HIGH-3 DoS guard)', async () => {
            const jwt = require('jsonwebtoken');
            // sub=99 — different user; actor is user_id=1 per beforeEach
            const refresh = jwt.sign({ sub: 99 }, 'test-secret');
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: refresh };
            authService.logout.mockResolvedValue({ message: 'OK' });

            await authController.logout(req, res, next);

            // Critical assertion: foreign refresh token must NOT be blacklisted
            expect(authService.blacklistToken).not.toHaveBeenCalled();
            // Logout still succeeds (best-effort)
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ success: true })
            );
        });

        test('blacklists non-JWT refresh token string (graceful — decode returns null)', async () => {
            // Legacy clients may send opaque tokens. jwt.decode returns null;
            // sub mismatch check is skipped; blacklist still runs.
            req.headers = { authorization: 'Bearer access-tok' };
            req.body = { refreshToken: 'opaque-token' };
            authService.logout.mockResolvedValue({ message: 'OK' });
            authService.blacklistToken.mockResolvedValue(undefined);

            await authController.logout(req, res, next);

            expect(authService.blacklistToken).toHaveBeenCalledWith('opaque-token', 'logout');
        });
    });

    describe('refreshToken', () => {
        test('returns 400 when refresh token is missing', async () => {
            req.body = {};
            await authController.refreshToken(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ error: 'Refresh token required' })
            );
        });

        test('refreshes session and emits cookies (no tokens in body)', async () => {
            req.body = { refreshToken: 'valid-refresh-token' };
            const mockTokens = {
                accessToken: 'new-access',
                refreshToken: 'new-refresh',
                tokenType: 'Bearer',
                expiresIn: '24h'
            };
            authService.refreshToken.mockResolvedValue(mockTokens);

            await authController.refreshToken(req, res, next);

            // [1A-FU2-S-M2] body must not contain accessToken/refreshToken
            // — the cookie set is the auth delivery, not JSON fields.
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    message: 'Token refreshed successfully'
                })
            );
            const body = res.json.mock.calls[0][0];
            expect(body.accessToken).toBeUndefined();
            expect(body.refreshToken).toBeUndefined();
        });

        test('returns 401 for INVALID_REFRESH_TOKEN error', async () => {
            req.body = { refreshToken: 'invalid' };
            const error = new Error('Invalid refresh');
            error.code = 'INVALID_REFRESH_TOKEN';
            authService.refreshToken.mockRejectedValue(error);

            await authController.refreshToken(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
        });

        test('returns 401 for USER_NOT_FOUND error', async () => {
            req.body = { refreshToken: 'valid-but-deleted-user' };
            const error = new Error('User not found');
            error.code = 'USER_NOT_FOUND';
            authService.refreshToken.mockRejectedValue(error);

            await authController.refreshToken(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
        });

        // M-6: a replayed refresh token (already consumed) is a client-error
        // condition — previously fell through to next(error) and surfaced as
        // a 500.
        test('returns 401 for TOKEN_REUSE error', async () => {
            req.body = { refreshToken: 'already-used' };
            const error = new Error('Refresh token already used');
            error.code = 'TOKEN_REUSE';
            authService.refreshToken.mockRejectedValue(error);

            await authController.refreshToken(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
            expect(next).not.toHaveBeenCalled();
        });

        test('calls next for unexpected errors', async () => {
            req.body = { refreshToken: 'token' };
            authService.refreshToken.mockRejectedValue(new Error('Unexpected'));

            await authController.refreshToken(req, res, next);

            expect(next).toHaveBeenCalled();
        });
    });

    describe('changePassword', () => {
        // [Q-16] Нестроковый пароль уходил в bcrypt.compare и давал 500.
        test.each([
            [{ currentPassword: 123, newPassword: 'NewPass1' }],
            [{ currentPassword: ['OldPass1'], newPassword: 'NewPass1' }],
            [{ currentPassword: 'OldPass1', newPassword: { a: 1 } }],
        ])('returns 400 for non-string passwords: %j', async (body) => {
            req.body = body;
            await authController.changePassword(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(authService.changePassword).not.toHaveBeenCalled();
        });

        test('returns 400 when currentPassword is missing', async () => {
            req.body = { newPassword: 'NewPass1' };
            await authController.changePassword(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('returns 400 when newPassword is missing', async () => {
            req.body = { currentPassword: 'OldPass1' };
            await authController.changePassword(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('returns success on successful password change', async () => {
            req.body = { currentPassword: 'OldPass1', newPassword: 'NewPass1' };
            authService.changePassword.mockResolvedValue({ message: 'OK' });

            await authController.changePassword(req, res, next);

            expect(authService.changePassword).toHaveBeenCalledWith(1, 'OldPass1', 'NewPass1');
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({
                    success: true,
                    message: 'Password changed successfully'
                })
            );
        });

        test('returns 404 for USER_NOT_FOUND error', async () => {
            req.body = { currentPassword: 'OldPass1', newPassword: 'NewPass1' };
            const error = new Error('User not found');
            error.code = 'USER_NOT_FOUND';
            authService.changePassword.mockRejectedValue(error);

            await authController.changePassword(req, res, next);

            expect(res.status).toHaveBeenCalledWith(404);
        });

        test('returns 400 for INVALID_CURRENT_PASSWORD error', async () => {
            req.body = { currentPassword: 'WrongPass1', newPassword: 'NewPass1' };
            const error = new Error('Invalid current password');
            error.code = 'INVALID_CURRENT_PASSWORD';
            authService.changePassword.mockRejectedValue(error);

            await authController.changePassword(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
        });

        test('responds 400 when service throws INVALID_PASSWORD', async () => {
            const req = {
                user: { user_id: 1 },
                body: { currentPassword: 'OldPass123', newPassword: 'short' }
            };
            const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
            const next = jest.fn();
            const err = new Error('Пароль должен содержать минимум 8 символов');
            err.code = 'INVALID_PASSWORD';
            authService.changePassword.mockRejectedValueOnce(err);

            await authController.changePassword(req, res, next);

            expect(res.status).toHaveBeenCalledWith(400);
            expect(res.json).toHaveBeenCalledWith({ error: 'Пароль должен содержать минимум 8 символов' });
            expect(next).not.toHaveBeenCalled();
        });

        test('calls next for unexpected errors', async () => {
            req.body = { currentPassword: 'OldPass1', newPassword: 'NewPass1' };
            authService.changePassword.mockRejectedValue(new Error('Unexpected'));

            await authController.changePassword(req, res, next);

            expect(next).toHaveBeenCalled();
        });

        test('supports userId from req.user.userId', async () => {
            req.user = { userId: 99 };
            req.body = { currentPassword: 'OldPass1', newPassword: 'NewPass1' };
            authService.changePassword.mockResolvedValue({ message: 'OK' });

            await authController.changePassword(req, res, next);

            expect(authService.changePassword).toHaveBeenCalledWith(99, 'OldPass1', 'NewPass1');
        });
    });

    // [Q-16] disable-2fa: нестроковый пароль — 400, до сверки с хэшем.
    describe('disable2FA', () => {
        test.each([123, ['x'], { a: 1 }, true])('returns 400 for non-string password: %p', async (password) => {
            req.body = { password };
            await authController.disable2FA(req, res, next);
            expect(res.status).toHaveBeenCalledWith(400);
            expect(authService.verifyReauthPassword).not.toHaveBeenCalled();
        });
    });

    // [S-AUTH-6] Ключ подключения 2FA: контроллер сверяет его под резервацией
    // попытки для ИСТОЧНИКА. Неверный ключ оставляет резервацию промахом;
    // любой другой исход её возвращает. Счётчик 2FA учётной записи не трогается.
    describe('2FA enrollment token', () => {
        const refusal = (code, statusCode) => Object.assign(new Error(code), { code, apiCode: code, statusCode });

        beforeEach(() => {
            req.tempUser = { user_id: 7, username: 'owner', role: 'admin' };
            req.ip = '203.0.113.10';
            authService.reserveEnrollmentAttempt.mockResolvedValue('src:203.0.113.10|enroll:uid:7');
            authService.releaseEnrollmentAttempt.mockResolvedValue();
        });

        test('setup2FA: token passed to the service under a source reservation, returned on success', async () => {
            req.body = { enrollmentToken: 'tok' };
            totpService.generateSetup.mockResolvedValue({ qrCodeUrl: 'data:image/png;base64,x', secret: 'S' });
            await authController.setup2FA(req, res, next);
            expect(authService.reserveEnrollmentAttempt).toHaveBeenCalledWith(7, '203.0.113.10');
            expect(totpService.generateSetup).toHaveBeenCalledWith(7, 'owner', 'tok');
            expect(authService.releaseEnrollmentAttempt).toHaveBeenCalledWith('src:203.0.113.10|enroll:uid:7');
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ secret: 'S' }));
        });

        test.each([['setup2FA', 'generateSetup'], ['confirm2FA', 'confirmSetup']])(
            '%s: invalid token → reservation kept (source miss), account counter untouched', async (handler, method) => {
                req.body = { code: '123456', enrollmentToken: 'bad' };
                const err = refusal('ENROLLMENT_TOKEN_INVALID', 403);
                totpService[method].mockRejectedValue(err);
                await authController[handler](req, res, next);
                expect(authService.releaseEnrollmentAttempt).not.toHaveBeenCalled();
                expect(authService.recordFailed2FA).not.toHaveBeenCalled();
                expect(next).toHaveBeenCalledWith(err);
            });

        test.each([
            ['setup2FA', 'generateSetup', '2FA is already enabled for this account', 409],
            ['confirm2FA', 'confirmSetup', '2FA is already enabled', 409],
        ])('%s: 2FA already enabled (double submit) → reservation returned', async (handler, method, msg, status) => {
            req.body = { code: '123456', enrollmentToken: 'tok' };
            totpService[method].mockRejectedValue(Object.assign(new Error(msg), { statusCode: status }));
            await authController[handler](req, res, next);
            expect(authService.releaseEnrollmentAttempt).toHaveBeenCalled();
        });

        test('confirm2FA: wrong TOTP code with a valid token → reservation returned, 400', async () => {
            req.body = { code: '000000', enrollmentToken: 'tok' };
            totpService.confirmSetup.mockRejectedValue(new Error('Invalid TOTP code'));
            await authController.confirm2FA(req, res, next);
            expect(authService.releaseEnrollmentAttempt).toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(400);
        });

        test.each([['setup2FA', 'generateSetup'], ['confirm2FA', 'confirmSetup']])(
            '%s: missing token → nothing reserved', async (handler, method) => {
                req.body = { code: '123456' };
                totpService[method].mockRejectedValue(refusal('ENROLLMENT_TOKEN_REQUIRED', 400));
                await authController[handler](req, res, next);
                expect(authService.reserveEnrollmentAttempt).not.toHaveBeenCalled();
            });

        test('locked source: reservation refuses before the service is called', async () => {
            req.body = { enrollmentToken: 'tok' };
            const err = refusal('ENROLLMENT_TOKEN_INVALID', 403);
            authService.reserveEnrollmentAttempt.mockRejectedValue(err);
            await authController.setup2FA(req, res, next);
            expect(totpService.generateSetup).not.toHaveBeenCalled();
            expect(next).toHaveBeenCalledWith(err);
        });

        test('a failing release does not turn success into an error', async () => {
            req.body = { code: '123456', enrollmentToken: 'tok' };
            totpService.confirmSetup.mockResolvedValue(['AAAA-BBBB-CCCC-DDDD']);
            authService.generateTokens.mockReturnValue({ accessToken: 'a', refreshToken: 'r' });
            authService.releaseEnrollmentAttempt.mockRejectedValue(new Error('db down'));
            await authController.confirm2FA(req, res, next);
            expect(totpService.confirmSetup).toHaveBeenCalledWith(7, '123456', 'tok');
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        });
    });
});
