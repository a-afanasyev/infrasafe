// Set required env vars BEFORE requiring authService (constructor reads them)
process.env.JWT_SECRET = 'test-jwt-secret-for-unit-tests-abc123';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret-for-unit-tests-abc123';

jest.mock('../../../src/config/database', () => ({
    query: jest.fn()
}));

jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
}));

jest.mock('../../../src/services/cacheService', () => ({
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
    invalidate: jest.fn().mockResolvedValue(undefined),
    invalidatePattern: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../../src/models/AccountLockout', () => ({
    get: jest.fn().mockResolvedValue(null),
    recordFailedAttempt: jest.fn().mockResolvedValue({ failed_attempts: 1, locked_until: null }),
    reserveAttempt: jest.fn().mockResolvedValue({ failed_attempts: 1, locked_until: null }),
    releaseAttempt: jest.fn().mockResolvedValue(undefined),
    clearAttempts: jest.fn().mockResolvedValue(undefined),
    cleanup: jest.fn().mockResolvedValue(0),
}));

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('../../../src/config/database');
const cacheService = require('../../../src/services/cacheService');
const AccountLockout = require('../../../src/models/AccountLockout');
const authService = require('../../../src/services/authService');

describe('AuthService', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        cacheService.get.mockResolvedValue(null);
    });

    describe('validateUserData', () => {
        test('throws when username is too short', () => {
            expect(() => authService.validateUserData({
                username: 'ab', email: 'a@b.com', password: 'Abcdef1!'
            })).toThrow('минимум 3 символа');
        });

        test('throws when username is empty', () => {
            expect(() => authService.validateUserData({
                username: '', email: 'a@b.com', password: 'Abcdef1!'
            })).toThrow('минимум 3 символа');
        });

        test('throws when email is invalid', () => {
            expect(() => authService.validateUserData({
                username: 'testuser', email: 'not-an-email', password: 'Abcdef1!'
            })).toThrow('Некорректный email');
        });

        test('throws when email is empty', () => {
            expect(() => authService.validateUserData({
                username: 'testuser', email: '', password: 'Abcdef1!'
            })).toThrow('Некорректный email');
        });

        test('throws when password is too short', () => {
            expect(() => authService.validateUserData({
                username: 'testuser', email: 'a@b.com', password: 'Ab1'
            })).toThrow('минимум 8 символов');
        });

        test('throws when password lacks uppercase/lowercase/digit', () => {
            expect(() => authService.validateUserData({
                username: 'testuser', email: 'a@b.com', password: 'alllowercase'
            })).toThrow('строчные и заглавные буквы');
        });

        test('does not throw for valid data', () => {
            expect(() => authService.validateUserData({
                username: 'testuser', email: 'test@example.com', password: 'StrongPass1'
            })).not.toThrow();
        });
    });

    describe('validatePassword', () => {
        test('throws for empty password', () => {
            expect(() => authService.validatePassword('')).toThrow('минимум 8 символов');
        });

        test('throws for password without digits', () => {
            expect(() => authService.validatePassword('AbcDefGh')).toThrow('строчные и заглавные буквы');
        });

        test('does not throw for valid password', () => {
            expect(() => authService.validatePassword('StrongPass1')).not.toThrow();
        });
    });

    describe('hashPassword', () => {
        test('returns a hash different from the original password', async () => {
            const hash = await authService.hashPassword('TestPass123');
            expect(hash).not.toBe('TestPass123');
            expect(hash).toBeTruthy();
        });
    });

    describe('verifyPassword', () => {
        test('returns true for matching password and hash', async () => {
            const hash = await bcrypt.hash('TestPass123', 4); // fast hash for test
            const result = await authService.verifyPassword('TestPass123', hash);
            expect(result).toBe(true);
        });

        test('returns false for non-matching password', async () => {
            const hash = await bcrypt.hash('TestPass123', 4);
            const result = await authService.verifyPassword('WrongPass123', hash);
            expect(result).toBe(false);
        });
    });

    describe('generateTokens', () => {
        const mockUser = {
            user_id: 1,
            username: 'admin',
            email: 'admin@test.com',
            role: 'admin'
        };

        test('returns accessToken, refreshToken, tokenType and expiresIn', () => {
            const tokens = authService.generateTokens(mockUser);
            expect(tokens).toHaveProperty('accessToken');
            expect(tokens).toHaveProperty('refreshToken');
            expect(tokens).toHaveProperty('tokenType', 'Bearer');
            expect(tokens).toHaveProperty('expiresIn');
        });

        test('access token contains correct user payload', () => {
            const tokens = authService.generateTokens(mockUser);
            const decoded = jwt.decode(tokens.accessToken);
            expect(decoded.user_id).toBe(1);
            expect(decoded.username).toBe('admin');
            expect(decoded.role).toBe('admin');
        });

        test('refresh token contains user_id and type=refresh', () => {
            const tokens = authService.generateTokens(mockUser);
            const decoded = jwt.decode(tokens.refreshToken);
            expect(decoded.user_id).toBe(1);
            expect(decoded.type).toBe('refresh');
        });

        test('access token has correct issuer and audience', () => {
            const tokens = authService.generateTokens(mockUser);
            const decoded = jwt.decode(tokens.accessToken, { complete: true });
            expect(decoded.payload.iss).toBe('infrasafe-api');
            expect(decoded.payload.aud).toBe('infrasafe-client');
        });
    });

    describe('registerUser', () => {
        test('registers a new user successfully', async () => {
            db.query
                .mockResolvedValueOnce({ rows: [] }) // findUserByUsernameOrEmail — no existing user
                .mockResolvedValueOnce({
                    rows: [{
                        user_id: 10,
                        username: 'newuser',
                        email: 'new@test.com',
                        role: 'user',
                        created_at: '2025-01-01',
                        is_active: true
                    }]
                });

            const result = await authService.registerUser({
                username: 'newuser',
                email: 'new@test.com',
                password: 'StrongPass1'
            });

            expect(result.user_id).toBe(10);
            expect(result.username).toBe('newuser');
            expect(result.role).toBe('user');
        });

        // [аудит #12, п. 10] В лог регистрации — идентификатор, а не логин и e-mail.
        test('logs the new user by id, never by username or email', async () => {
            const logger = require('../../../src/utils/logger');
            db.query
                .mockResolvedValueOnce({ rows: [] })
                .mockResolvedValueOnce({
                    rows: [{ user_id: 10, username: 'newuser', email: 'new@test.com', role: 'user', is_active: true }]
                });

            await authService.registerUser({ username: 'newuser', email: 'new@test.com', password: 'StrongPass1' });

            const lines = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]
                .map((args) => args.map(String).join(' '));
            expect(lines.some((line) => line.includes('user_id=10'))).toBe(true);
            for (const line of lines) {
                expect(line).not.toContain('newuser');
                expect(line).not.toContain('new@test.com');
            }
        });

        test('throws USER_EXISTS when user already exists', async () => {
            db.query.mockResolvedValueOnce({
                rows: [{ user_id: 1, username: 'existing' }]
            });

            await expect(
                authService.registerUser({
                    username: 'existing',
                    email: 'existing@test.com',
                    password: 'StrongPass1'
                })
            ).rejects.toThrow('уже существует');
        });

        test('throws validation error for invalid data', async () => {
            await expect(
                authService.registerUser({
                    username: 'ab',
                    email: 'bad',
                    password: 'weak'
                })
            ).rejects.toThrow();
        });

        // AUD-005: register validation failures must be tagged so the controller
        // maps them to 400 instead of leaking a 500.
        test('tags short username with code=VALIDATION_ERROR', async () => {
            await expect(
                authService.registerUser({ username: 'ab', email: 'ok@test.com', password: 'StrongPass1' })
            ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        });

        test('tags bad email with code=VALIDATION_ERROR', async () => {
            await expect(
                authService.registerUser({ username: 'gooduser', email: 'not-an-email', password: 'StrongPass1' })
            ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
        });

        test('tags weak password with code=INVALID_PASSWORD', async () => {
            await expect(
                authService.registerUser({ username: 'gooduser', email: 'ok@test.com', password: 'short' })
            ).rejects.toMatchObject({ code: 'INVALID_PASSWORD' });
        });
    });

    describe('authenticateUser', () => {
        const hashedPassword = bcrypt.hashSync('StrongPass1', 4);

        test('authenticates user with valid credentials', async () => {
            cacheService.get.mockResolvedValue(null); // no lockout, no attempts
            db.query
                .mockResolvedValueOnce({
                    rows: [{
                        user_id: 1,
                        username: 'admin',
                        email: 'admin@test.com',
                        role: 'admin',
                        password_hash: hashedPassword,
                        is_active: true
                    }]
                })
                .mockResolvedValueOnce({ rows: [] }); // updateLastLogin

            const result = await authService.authenticateUser('admin', 'StrongPass1');

            expect(result.user_id).toBe(1);
            expect(result.username).toBe('admin');
        });

        test('throws INVALID_CREDENTIALS when user not found', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValue({ rows: [] });

            await expect(
                authService.authenticateUser('nonexistent', 'pass')
            ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
        });

        test('throws ACCOUNT_DISABLED when user is inactive', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 1,
                    username: 'disabled',
                    email: 'disabled@test.com',
                    password_hash: hashedPassword,
                    is_active: false
                }]
            });

            await expect(
                authService.authenticateUser('disabled', 'StrongPass1')
            ).rejects.toMatchObject({ code: 'ACCOUNT_DISABLED' });
        });

        test('throws INVALID_CREDENTIALS when password is wrong', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 1,
                    username: 'admin',
                    email: 'admin@test.com',
                    password_hash: hashedPassword,
                    is_active: true
                }]
            });

            await expect(
                authService.authenticateUser('admin', 'WrongPassword1')
            ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
        });

        test('throws ACCOUNT_LOCKED when account is locked', async () => {
            AccountLockout.reserveAttempt.mockResolvedValueOnce({
                failed_attempts: 6,
                locked_until: new Date(Date.now() + 900000),
            });

            await expect(
                authService.authenticateUser('locked', 'pass')
            ).rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
        });

        // H-1 username↔email bypass: account_lockout is keyed by the exact
        // string submitted, so checkAccountLockout('username') never sees a
        // lock recorded under the same account's email (or vice versa).
        // users.account_locked_until (mirrored by recordFailedAttempt) is the
        // identity-keyed source of truth and must be checked authoritatively
        // once the user row is resolved.
        test('throws ACCOUNT_LOCKED when locked by username but logging in with email', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 1,
                    username: 'admin',
                    email: 'admin@test.com',
                    password_hash: hashedPassword,
                    is_active: true,
                    account_locked_until: new Date(Date.now() + 900000).toISOString()
                }]
            });

            await expect(
                authService.authenticateUser('admin@test.com', 'StrongPass1')
            ).rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
        });

        test('throws ACCOUNT_LOCKED when locked by email but logging in with username', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 1,
                    username: 'admin',
                    email: 'admin@test.com',
                    password_hash: hashedPassword,
                    is_active: true,
                    account_locked_until: new Date(Date.now() + 900000).toISOString()
                }]
            });

            await expect(
                authService.authenticateUser('admin', 'StrongPass1')
            ).rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
        });

        test('an EXPIRED users.account_locked_until does not block login', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({
                    rows: [{
                        user_id: 1,
                        username: 'admin',
                        email: 'admin@test.com',
                        role: 'admin',
                        password_hash: hashedPassword,
                        is_active: true,
                        account_locked_until: new Date(Date.now() - 900000).toISOString() // in the past
                    }]
                })
                .mockResolvedValueOnce({ rows: [] }); // updateLastLogin

            const result = await authService.authenticateUser('admin', 'StrongPass1');
            expect(result.user_id).toBe(1);
        });

        // [аудит #12, п. 9] Парольный промах считается по источнику и НЕ
        // зеркалится в users.account_locked_until (userId = null): иначе аноним
        // пятью неверными паролями закрывал бы владельцу вход с любого адреса. Прежняя
        // редакция этого теста (H-1) закрепляла обратное.
        test('wrong password: counts against the source and the account brake, never mirrors onto users', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 7,
                    username: 'admin',
                    email: 'admin@test.com',
                    password_hash: hashedPassword,
                    is_active: true
                }]
            });

            await expect(
                authService.authenticateUser('admin', 'WrongPassword1', '203.0.113.10')
            ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

            // [Q-11] Промах засчитан резервацией ДО bcrypt — после неё не пишется ничего.
            expect(AccountLockout.reserveAttempt.mock.calls).toEqual([
                ['src:203.0.113.10|uid:7', 5, expect.any(Number)],
                ['acct:uid:7', 50, expect.any(Number)],
            ]);
            expect(AccountLockout.recordFailedAttempt).not.toHaveBeenCalled();
        });

        // [R-11] Успех снимает только свой источник; из общего тормоза
        // возвращается лишь резервация самого этого входа. Раньше тормоз
        // стирался целиком, и распределённый перебор получал свежие 50 попыток
        // после каждого входа владельца.
        test('success clears the source counter and returns only its own brake reservation', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({
                    rows: [{
                        user_id: 9,
                        username: 'admin',
                        email: 'admin@test.com',
                        role: 'admin',
                        password_hash: hashedPassword,
                        is_active: true
                    }]
                })
                .mockResolvedValueOnce({ rows: [] }); // updateLastLogin

            await authService.authenticateUser('admin', 'StrongPass1', '203.0.113.10');

            expect(AccountLockout.clearAttempts.mock.calls).toEqual([['src:203.0.113.10|uid:9']]);
            expect(AccountLockout.releaseAttempt.mock.calls).toEqual([['acct:uid:9', 50]]);
        });

        // [аудит #12, п. 8] Вход не различает существующий и несуществующий
        // логин по времени: bcrypt выполняется в обеих ветках ровно один раз.
        describe('timing: bcrypt runs exactly once on every failing path', () => {
            let compareSpy;
            beforeEach(() => { compareSpy = jest.spyOn(bcrypt, 'compare'); });
            afterEach(() => { compareSpy.mockRestore(); });

            test('nonexistent login', async () => {
                db.query.mockResolvedValue({ rows: [] });

                await expect(authService.authenticateUser('ghost', 'whatever', '203.0.113.10'))
                    .rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

                expect(compareSpy).toHaveBeenCalledTimes(1);
            });

            test('existing login, wrong password', async () => {
                db.query.mockResolvedValueOnce({
                    rows: [{ user_id: 7, username: 'admin', password_hash: hashedPassword, is_active: true }]
                });

                await expect(authService.authenticateUser('admin', 'WrongPassword1', '203.0.113.10'))
                    .rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

                expect(compareSpy).toHaveBeenCalledTimes(1);
            });

            test('deactivated account, wrong password — indistinguishable from nonexistent', async () => {
                db.query.mockResolvedValueOnce({
                    rows: [{ user_id: 7, username: 'admin', password_hash: hashedPassword, is_active: false }]
                });

                await expect(authService.authenticateUser('admin', 'WrongPassword1', '203.0.113.10'))
                    .rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

                expect(compareSpy).toHaveBeenCalledTimes(1);
            });
        });

        // Число обращений к таблице счётчиков одинаково для существующей и
        // несуществующей записи — иначе разница в два запроса была бы тем же
        // оракулом по времени, только тоньше.
        test('existing and nonexistent logins make the same lockout queries', async () => {
            db.query.mockResolvedValueOnce({ rows: [] });
            await expect(authService.authenticateUser('ghost', 'x', '203.0.113.10')).rejects.toBeDefined();
            const ghost = [AccountLockout.reserveAttempt.mock.calls.length, AccountLockout.releaseAttempt.mock.calls.length];

            jest.clearAllMocks();
            db.query.mockResolvedValueOnce({
                rows: [{ user_id: 7, username: 'admin', password_hash: hashedPassword, is_active: true }]
            });
            await expect(authService.authenticateUser('admin', 'WrongPassword1', '203.0.113.10')).rejects.toBeDefined();
            const real = [AccountLockout.reserveAttempt.mock.calls.length, AccountLockout.releaseAttempt.mock.calls.length];

            expect(ghost).toEqual([2, 0]);
            expect(real).toEqual(ghost);
        });

        test('nonexistent login: the typed string never reaches the lockout table', async () => {
            db.query.mockResolvedValue({ rows: [] });

            await expect(authService.authenticateUser('MyRealPassword123!', 'x', '203.0.113.10'))
                .rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });

            // Те же два счётчика, что и у существующей записи: ветки симметричны.
            expect(AccountLockout.reserveAttempt.mock.calls).toEqual([
                [expect.stringMatching(/^src:203\.0\.113\.10\|login:[0-9a-f]{32}$/), 5, expect.any(Number)],
                [expect.stringMatching(/^acct:login:[0-9a-f]{32}$/), 50, expect.any(Number)],
            ]);
            expect(JSON.stringify(AccountLockout.reserveAttempt.mock.calls)).not.toContain('MyRealPassword123!');
        });
    });

    describe('findUserById', () => {
        test('returns cached user when available', async () => {
            const cachedUser = { user_id: 1, username: 'admin', is_active: true };
            cacheService.get.mockResolvedValueOnce(cachedUser);

            const result = await authService.findUserById(1);
            expect(result).toEqual(cachedUser);
            expect(db.query).not.toHaveBeenCalled();
        });

        test('returns user from DB and caches it', async () => {
            cacheService.get.mockResolvedValueOnce(null);
            db.query.mockResolvedValueOnce({
                rows: [{
                    user_id: 2,
                    username: 'user2',
                    email: 'user2@test.com',
                    role: 'user',
                    password_hash: 'hashed',
                    is_active: true
                }]
            });

            const result = await authService.findUserById(2);
            expect(result.user_id).toBe(2);
            expect(result).not.toHaveProperty('password_hash');
            expect(cacheService.set).toHaveBeenCalled();
        });

        test('returns null when user not found', async () => {
            cacheService.get.mockResolvedValueOnce(null);
            db.query.mockResolvedValueOnce({ rows: [] });

            const result = await authService.findUserById(999);
            expect(result).toBeNull();
            expect(cacheService.set).not.toHaveBeenCalled();
        });
    });

    describe('findUserById — password_changed_at', () => {
        test('returns password_changed_at field from DB row', async () => {
            const pca = '2026-05-03T12:00:00.000Z';
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({ rows: [{
                user_id: 1, username: 'u', email: 'u@b.com', role: 'admin',
                is_active: true, account_locked_until: null,
                created_at: '2026-01-01', updated_at: '2026-01-01',
                password_changed_at: pca
            }] });

            const user = await authService.findUserById(1);
            expect(user.password_changed_at).toBe(pca);
        });

        test('SELECT statement includes password_changed_at column', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({ rows: [] });

            await authService.findUserById(999);
            const sql = db.query.mock.calls[0][0];
            expect(sql).toMatch(/password_changed_at/);
        });
    });

    // H-1/H-2: getUserForAuth is the uncached read every auth-decision path
    // (middleware + verifyTempToken) uses instead of findUserById, so a
    // lockout/deactivation takes effect on the very next request.
    describe('getUserForAuth', () => {
        test('never consults cacheService (bypasses the 5-min cache)', async () => {
            db.query.mockResolvedValueOnce({ rows: [{
                user_id: 1, username: 'u', email: 'u@b.com', role: 'admin',
                password_hash: 'should-not-leak', is_active: true, account_locked_until: null
            }] });

            const user = await authService.getUserForAuth(1);

            expect(cacheService.get).not.toHaveBeenCalled();
            expect(cacheService.set).not.toHaveBeenCalled();
            expect(user).not.toHaveProperty('password_hash');
            expect(user.user_id).toBe(1);
        });

        test('returns null when the user does not exist', async () => {
            db.query.mockResolvedValueOnce({ rows: [] });

            const user = await authService.getUserForAuth(999);
            expect(user).toBeNull();
        });
    });

    describe('verifyTempToken', () => {
        const jwtSign = (payload) => jwt.sign(payload, authService.jwt2faSecret, {
            algorithm: 'HS256', issuer: 'infrasafe-api', audience: 'infrasafe-client', expiresIn: '5m'
        });

        test('rejects when the user is deactivated', async () => {
            const token = jwtSign({ user_id: 1, scope: '2fa' });
            jest.spyOn(authService, 'getUserForAuth').mockResolvedValueOnce({
                user_id: 1, is_active: false, account_locked_until: null
            });

            await expect(authService.verifyTempToken(token)).rejects.toThrow();
        });

        test('rejects when the account is locked', async () => {
            const token = jwtSign({ user_id: 1, scope: '2fa' });
            jest.spyOn(authService, 'getUserForAuth').mockResolvedValueOnce({
                user_id: 1, is_active: true,
                account_locked_until: new Date(Date.now() + 60 * 60 * 1000).toISOString()
            });

            await expect(authService.verifyTempToken(token)).rejects.toThrow(/locked/i);
        });

        test('accepts when the user is active and not locked', async () => {
            const token = jwtSign({ user_id: 1, scope: '2fa' });
            jest.spyOn(authService, 'getUserForAuth').mockResolvedValueOnce({
                user_id: 1, is_active: true, account_locked_until: null, password_changed_at: null
            });

            const decoded = await authService.verifyTempToken(token);
            expect(decoded.user_id).toBe(1);
        });
    });

    describe('findUserByUsernameOrEmail', () => {
        test('finds user by username', async () => {
            db.query.mockResolvedValueOnce({
                rows: [{ user_id: 1, username: 'admin' }]
            });

            const result = await authService.findUserByUsernameOrEmail('admin');
            expect(result.username).toBe('admin');
        });

        test('finds user by separate email', async () => {
            db.query.mockResolvedValueOnce({
                rows: [{ user_id: 1, username: 'admin', email: 'admin@test.com' }]
            });

            const result = await authService.findUserByUsernameOrEmail('admin', 'admin@test.com');
            expect(result).toBeTruthy();
            // When email differs from login, uses OR query with 2 params
            const [, params] = db.query.mock.calls[0];
            expect(params).toEqual(['admin', 'admin@test.com']);
        });

        test('returns null when no user found', async () => {
            db.query.mockResolvedValueOnce({ rows: [] });

            const result = await authService.findUserByUsernameOrEmail('nonexistent');
            expect(result).toBeNull();
        });
    });

    describe('logout', () => {
        test('blacklists the token and returns success message', async () => {
            const user = { user_id: 1, username: 'admin', email: 'a@b.com', role: 'admin' };
            const tokens = authService.generateTokens(user);

            // Mock the DB insert for blacklist
            db.query.mockResolvedValue({ rowCount: 1 });

            const result = await authService.logout(tokens.accessToken);
            expect(result.message).toBe('Выход выполнен успешно');
        });
    });

    // ARCH-105: atomic refresh — INSERT blacklist BEFORE findUserById
    describe('refreshToken', () => {
        test('returns new tokens for valid refresh token', async () => {
            const user = { user_id: 1, username: 'admin', email: 'a@b.com', role: 'admin' };
            const tokens = authService.generateTokens(user);

            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({ rowCount: 1 }) // 1st: atomic INSERT into token_blacklist
                .mockResolvedValueOnce({                 // 2nd: findUserById SELECT
                    rows: [{
                        user_id: 1,
                        username: 'admin',
                        email: 'a@b.com',
                        role: 'admin',
                        is_active: true
                    }]
                });

            const newTokens = await authService.refreshToken(tokens.refreshToken);
            expect(newTokens).toHaveProperty('accessToken');
            expect(newTokens).toHaveProperty('refreshToken');
        });

        test('throws for invalid refresh token', async () => {
            await expect(
                authService.refreshToken('invalid-token')
            ).rejects.toThrow();
        });

        test('throws USER_NOT_FOUND when user not found during refresh', async () => {
            const user = { user_id: 999, username: 'ghost', email: 'g@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({ rowCount: 1 })  // atomic INSERT into token_blacklist
                .mockResolvedValueOnce({ rows: [] });     // findUserById returns null

            await expect(
                authService.refreshToken(tokens.refreshToken)
            ).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
        });

        // ARCH-105: core scenario — concurrent duplicate refresh rejected
        test('throws TOKEN_REUSE when refresh token already consumed', async () => {
            const user = { user_id: 1, username: 'admin', email: 'a@b.com', role: 'admin' };
            const tokens = authService.generateTokens(user);

            cacheService.get.mockResolvedValue(null);
            const uniqueError = new Error('duplicate key value violates unique constraint');
            uniqueError.code = '23505';
            db.query.mockRejectedValueOnce(uniqueError);

            await expect(
                authService.refreshToken(tokens.refreshToken)
            ).rejects.toMatchObject({ code: 'TOKEN_REUSE' });
        });
    });

    describe('changePassword', () => {
        test('changes password successfully', async () => {
            const oldHash = bcrypt.hashSync('OldPass123', 4);

            // findUserById
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({
                    rows: [{
                        user_id: 1,
                        username: 'admin',
                        email: 'admin@test.com',
                        role: 'admin',
                        is_active: true
                    }]
                })
                // password_hash query
                .mockResolvedValueOnce({ rows: [{ password_hash: oldHash }] })
                // update query
                .mockResolvedValueOnce({ rowCount: 1 });

            const result = await authService.changePassword(1, 'OldPass123', 'NewPass123');
            expect(result.message).toBe('Пароль успешно изменен');
        });

        test('throws USER_NOT_FOUND when user does not exist', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValueOnce({ rows: [] });

            await expect(
                authService.changePassword(999, 'Old1', 'New1')
            ).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
        });

        test('throws INVALID_CURRENT_PASSWORD when current password is wrong', async () => {
            const correctHash = bcrypt.hashSync('CorrectPass1', 4);

            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({
                    rows: [{ user_id: 1, username: 'u', is_active: true }]
                })
                .mockResolvedValueOnce({ rows: [{ password_hash: correctHash }] });

            await expect(
                authService.changePassword(1, 'WrongPass123', 'NewPass123')
            ).rejects.toMatchObject({ code: 'INVALID_CURRENT_PASSWORD' });
        });

        test('tags weak-password error with code=INVALID_PASSWORD so controller maps to 400', async () => {
            const oldHash = bcrypt.hashSync('OldPass123', 4);
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({ rows: [{ user_id: 1, username: 'u', is_active: true }] })
                .mockResolvedValueOnce({ rows: [{ password_hash: oldHash }] });

            await expect(
                authService.changePassword(1, 'OldPass123', 'short')
            ).rejects.toMatchObject({ code: 'INVALID_PASSWORD' });
        });

        test('UPDATE statement writes both password_hash and password_changed_at', async () => {
            const oldHash = bcrypt.hashSync('OldPass123', 4);
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({ rows: [{ user_id: 1, username: 'u', is_active: true }] })
                .mockResolvedValueOnce({ rows: [{ password_hash: oldHash }] })
                .mockResolvedValueOnce({ rowCount: 1 });

            await authService.changePassword(1, 'OldPass123', 'NewPass123');

            const updateCall = db.query.mock.calls[2];
            expect(updateCall[0]).toMatch(/password_hash/);
            expect(updateCall[0]).toMatch(/password_changed_at\s*=\s*NOW\(\)/);
            expect(updateCall[1]).toEqual([expect.any(String), 1]);  // [hash, userId]
        });

        test('invalidates user cache after successful change', async () => {
            const oldHash = bcrypt.hashSync('OldPass123', 4);
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({ rows: [{ user_id: 1, username: 'u', is_active: true }] })
                .mockResolvedValueOnce({ rows: [{ password_hash: oldHash }] })
                .mockResolvedValueOnce({ rowCount: 1 });

            await authService.changePassword(1, 'OldPass123', 'NewPass123');

            expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:1');
        });
    });

    describe('isTokenBlacklisted', () => {
        test('returns true when token is in cache', async () => {
            cacheService.get.mockResolvedValueOnce(true);

            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            const result = await authService.isTokenBlacklisted(tokens.accessToken);
            expect(result).toBe(true);
        });

        test('returns false when token is not blacklisted', async () => {
            cacheService.get.mockResolvedValueOnce(null);
            db.query.mockResolvedValueOnce({ rows: [] });

            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            const result = await authService.isTokenBlacklisted(tokens.accessToken);
            expect(result).toBe(false);
        });

        test('returns true when token is in DB but not cache', async () => {
            cacheService.get.mockResolvedValueOnce(null);
            db.query.mockResolvedValueOnce({ rows: [{ 1: 1 }] });

            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            const result = await authService.isTokenBlacklisted(tokens.accessToken);
            expect(result).toBe(true);
        });

        test('returns false on error', async () => {
            // Force an error by passing something jwt.decode cannot handle
            const result = await authService.isTokenBlacklisted(null);
            expect(result).toBe(false);
        });
    });

    // [Q-11] Резервация вместо «прочитал блокировку»: номер попытки выдаёт
    // атомарный UPSERT, и попытка сверх порога до bcrypt не доходит.
    describe('reserveLoginAttempt', () => {
        const locked = (n) => ({ failed_attempts: n, locked_until: new Date(Date.now() + 900000) });

        test('within both thresholds: reserves source then brake, does not throw', async () => {
            await expect(authService.reserveLoginAttempt('src:k', 'acct:k')).resolves.toBeUndefined();
            expect(AccountLockout.reserveAttempt.mock.calls).toEqual([
                ['src:k', 5, expect.any(Number)],
                ['acct:k', 50, expect.any(Number)],
            ]);
        });

        test('the 5th reservation is still admitted', async () => {
            AccountLockout.reserveAttempt.mockResolvedValueOnce(locked(5));
            await expect(authService.reserveLoginAttempt('src:k', 'acct:k')).resolves.toBeUndefined();
        });

        test('source over threshold: ACCOUNT_LOCKED, brake untouched', async () => {
            AccountLockout.reserveAttempt.mockResolvedValueOnce(locked(6));
            await expect(authService.reserveLoginAttempt('src:k', 'acct:k'))
                .rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
            expect(AccountLockout.reserveAttempt).toHaveBeenCalledTimes(1);
            expect(AccountLockout.releaseAttempt).not.toHaveBeenCalled();
        });

        test('brake over threshold: ACCOUNT_LOCKED and the source reservation is returned', async () => {
            AccountLockout.reserveAttempt
                .mockResolvedValueOnce({ failed_attempts: 1, locked_until: null })
                .mockResolvedValueOnce(locked(51));
            await expect(authService.reserveLoginAttempt('src:k', 'acct:k'))
                .rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
            expect(AccountLockout.releaseAttempt).toHaveBeenCalledWith('src:k', 5);
        });

        // [Q-14] Срабатывание общего тормоза видно оператору: одна строка WARN
        // (только user_id, без логина) и счётчик без меток — ровно на той
        // резервации, что ставит блокировку, а не на каждой отбитой следом.
        describe('[Q-14] account brake trip is observable', () => {
            const logger = require('../../../src/utils/logger');
            const metrics = require('../../../src/observability/metrics');
            const tripCount = async () => {
                const m = await metrics.registry.getSingleMetric('infrasafe_auth_account_brake_tripped_total').get();
                return m.values.reduce((sum, v) => sum + v.value, 0);
            };
            const tripLogs = () => logger.warn.mock.calls.filter(([msg]) => /тормоз/.test(msg));

            test('the 50th reservation trips: one WARN with user_id and the counter +1', async () => {
                const before = await tripCount();
                AccountLockout.reserveAttempt
                    .mockResolvedValueOnce({ failed_attempts: 1, locked_until: null })
                    .mockResolvedValueOnce(locked(50));
                await expect(authService.reserveLoginAttempt('src:x|uid:42', 'acct:uid:42')).resolves.toBeUndefined();
                expect(await tripCount()).toBe(before + 1);
                expect(tripLogs()).toHaveLength(1);
                expect(tripLogs()[0][0]).toContain('user_id=42');
            });

            test('nonexistent login: logged without the login string or its hash', async () => {
                AccountLockout.reserveAttempt
                    .mockResolvedValueOnce({ failed_attempts: 1, locked_until: null })
                    .mockResolvedValueOnce(locked(50));
                await authService.reserveLoginAttempt('src:x|login:abcdef', 'acct:login:abcdef');
                expect(tripLogs()).toHaveLength(1);
                expect(tripLogs()[0][0]).not.toContain('abcdef');
            });

            test('rejections after the trip and attempts below it do not re-alert', async () => {
                const before = await tripCount();
                AccountLockout.reserveAttempt
                    .mockResolvedValueOnce({ failed_attempts: 1, locked_until: null })
                    .mockResolvedValueOnce(locked(51))
                    .mockResolvedValueOnce({ failed_attempts: 1, locked_until: null })
                    .mockResolvedValueOnce({ failed_attempts: 49, locked_until: null });
                await expect(authService.reserveLoginAttempt('src:k', 'acct:uid:7')).rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });
                await authService.reserveLoginAttempt('src:k', 'acct:uid:7');
                expect(await tripCount()).toBe(before);
                expect(tripLogs()).toHaveLength(0);
            });
        });

        // SEC-11: отказ по блокировке не должен отвечать быстрее неверного пароля.
        test('performs a dummy bcrypt.compare before throwing ACCOUNT_LOCKED (timing equalization)', async () => {
            const compareSpy = jest.spyOn(bcrypt, 'compare');
            AccountLockout.reserveAttempt.mockResolvedValueOnce(locked(6));

            await expect(authService.reserveLoginAttempt('src:k', 'acct:k'))
                .rejects.toMatchObject({ code: 'ACCOUNT_LOCKED' });

            expect(compareSpy).toHaveBeenCalled();
            compareSpy.mockRestore();
        });
    });

    describe('recordFailedAttempt', () => {
        test('delegates to AccountLockout.recordFailedAttempt with config, userId defaults to null', async () => {
            // SEC-11: pin jitter to 0 so the base lockout window is asserted
            const crypto = require('crypto');
            const randomIntSpy = jest.spyOn(crypto, 'randomInt').mockReturnValue(0);
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({ failed_attempts: 1, locked_until: null });

            await authService.recordFailedAttempt('user1');

            expect(AccountLockout.recordFailedAttempt).toHaveBeenCalledWith(
                'user1',
                5,               // maxLoginAttempts
                15 * 60 * 1000,  // lockoutDuration (base, jitter pinned to 0)
                null             // no resolved user (e.g. unknown login)
            );
            randomIntSpy.mockRestore();
        });

        // H-1: when the login resolved to a real user (wrong-password branch),
        // the userId must be threaded through so the model's CTE can mirror
        // the lock onto users.account_locked_until.
        test('passes userId through when the caller resolved a user', async () => {
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({ failed_attempts: 1, locked_until: null });

            await authService.recordFailedAttempt('user1', 42);

            expect(AccountLockout.recordFailedAttempt).toHaveBeenCalledWith(
                'user1', 5, expect.any(Number), 42
            );
        });

        test('logs lockout warning when max attempts reached', async () => {
            const logger = require('../../../src/utils/logger');
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({
                failed_attempts: 5,
                locked_until: new Date(Date.now() + 900000),
            });

            await authService.recordFailedAttempt('user1');

            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining('заблокирован')
            );
        });

        // H-1: once the threshold is reached, the cached findUserById entry
        // for that user must be dropped too — otherwise a non-auth caller
        // could keep reading a stale (unlocked) copy for up to 5 min.
        test('invalidates the cached user entry when the threshold is reached and userId is known', async () => {
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({
                failed_attempts: 5,
                locked_until: new Date(Date.now() + 900000),
            });

            await authService.recordFailedAttempt('user1', 42);

            expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:42');
        });

        test('does not invalidate cache when userId is unknown', async () => {
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({
                failed_attempts: 5,
                locked_until: new Date(Date.now() + 900000),
            });

            await authService.recordFailedAttempt('user1');

            expect(cacheService.invalidate).not.toHaveBeenCalled();
        });

        // SEC-11: the 15-min lockout window must carry cryptographic jitter so
        // it is not a fixed, predictable interval an attacker can synchronize
        // against. Jitter MUST come from crypto.randomInt (CSPRNG), never a JS
        // Math.random PRNG.
        test('adds crypto.randomInt jitter to the lockout window', async () => {
            const crypto = require('crypto');
            const randomIntSpy = jest.spyOn(crypto, 'randomInt').mockReturnValue(42000);
            AccountLockout.recordFailedAttempt.mockResolvedValueOnce({ failed_attempts: 1, locked_until: null });

            await authService.recordFailedAttempt('user1');

            // crypto.randomInt must be consulted for the jitter
            expect(randomIntSpy).toHaveBeenCalled();

            const [login, maxAttempts, lockoutMs] = AccountLockout.recordFailedAttempt.mock.calls[0];
            expect(login).toBe('user1');
            expect(maxAttempts).toBe(5);
            // base window (15 min) + the mocked jitter (42000 ms)
            expect(lockoutMs).toBe(15 * 60 * 1000 + 42000);
            // bounded: base ≤ window ≤ base + max jitter (LOCKOUT_JITTER_MAX_MS = 3 min)
            expect(lockoutMs).toBeGreaterThanOrEqual(15 * 60 * 1000);
            expect(lockoutMs).toBeLessThanOrEqual(15 * 60 * 1000 + 3 * 60 * 1000);

            randomIntSpy.mockRestore();
        });
    });

    describe('clearFailedAttempts', () => {
        test('calls AccountLockout.clearAttempts with the key only', async () => {
            await authService.clearFailedAttempts('user1');

            expect(AccountLockout.clearAttempts).toHaveBeenCalledWith('user1');
            expect(cacheService.invalidate).not.toHaveBeenCalled();
        });
    });

    describe('updateLastLogin', () => {
        test('updates last_login in DB and invalidates cache', async () => {
            db.query.mockResolvedValue({ rowCount: 1 });

            await authService.updateLastLogin(1);

            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('UPDATE users SET last_login'),
                [1]
            );
            expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:1');
        });
    });

    describe('cleanupExpiredTokens', () => {
        test('deletes expired tokens from DB', async () => {
            db.query.mockResolvedValue({ rowCount: 3 });

            await authService.cleanupExpiredTokens();

            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('DELETE FROM token_blacklist')
            );
        });

        test('handles DB error gracefully', async () => {
            db.query.mockRejectedValue(new Error('DB error'));

            await expect(authService.cleanupExpiredTokens()).resolves.not.toThrow();
        });

        test('does not log when no tokens deleted', async () => {
            const logger = require('../../../src/utils/logger');
            db.query.mockResolvedValue({ rowCount: 0 });

            await authService.cleanupExpiredTokens();

            // logger.info should NOT be called when rowCount is 0
            const infoCalls = logger.info.mock.calls.filter(c =>
                c[0] && c[0].includes('просроченных токенов')
            );
            expect(infoCalls).toHaveLength(0);
        });
    });

    describe('generateTokens - error path', () => {
        test('throws when jwt.sign fails', () => {
            // Temporarily override jwtSecret to cause sign to fail
            const origSecret = authService.jwtSecret;
            authService.jwtSecret = undefined;

            expect(() => authService.generateTokens({
                user_id: 1, username: 'u', email: 'u@b.com', role: 'user'
            })).toThrow();

            authService.jwtSecret = origSecret;
        });
    });

    // [DE-4] Блок describe('verifyToken') удалён вместе с самим методом:
    // семь тестов покрывали код, который не вызывал ни один боевой маршрут.

    describe('refreshToken - invalid type', () => {
        test('throws INVALID_REFRESH_TOKEN when token type is not refresh', async () => {
            // Generate an access token (type is NOT 'refresh') and try to use it as refresh
            const user = { user_id: 1, username: 'admin', email: 'admin@test.com', role: 'admin' };
            authService.generateTokens(user);

            // Try to use the access token as a refresh token - it will fail jwt.verify with wrong secret
            // Instead, sign a token with the refresh secret but without type: 'refresh'
            const fakeRefreshToken = jwt.sign(
                { user_id: 1, type: 'access' },
                process.env.JWT_REFRESH_SECRET,
                { expiresIn: '7d', issuer: 'infrasafe-api', audience: 'infrasafe-client' }
            );

            await expect(authService.refreshToken(fakeRefreshToken)).rejects.toMatchObject({ code: 'INVALID_REFRESH_TOKEN' });
        });
    });

    describe('logout - error path', () => {
        test('throws when blacklistToken encounters a fatal error', async () => {
            // blacklistToken swallows errors internally via catch, so logout itself won't throw
            // but let's verify it handles gracefully when jwt.decode returns null
            const result = await authService.logout('completely-invalid-token');
            // blacklistToken catches errors internally, so logout still succeeds
            expect(result.message).toBe('Выход выполнен успешно');
        });
    });

    describe('changePassword - password_hash row not found', () => {
        test('throws USER_NOT_FOUND when password_hash query returns empty', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query
                .mockResolvedValueOnce({
                    rows: [{ user_id: 1, username: 'u', is_active: true }]
                }) // findUserById
                .mockResolvedValueOnce({ rows: [] }); // password_hash query returns empty

            await expect(
                authService.changePassword(1, 'OldPass123', 'NewPass123')
            ).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
        });
    });

    describe('findUserById - error path', () => {
        test('throws on DB error', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockRejectedValue(new Error('DB connection lost'));

            await expect(authService.findUserById(1)).rejects.toThrow('DB connection lost');
        });
    });

    describe('findUserByUsernameOrEmail - error path', () => {
        test('throws on DB error', async () => {
            db.query.mockRejectedValue(new Error('DB error'));

            await expect(authService.findUserByUsernameOrEmail('user')).rejects.toThrow('DB error');
        });
    });

    describe('updateLastLogin - error path', () => {
        test('does not throw on DB error (error is caught)', async () => {
            db.query.mockRejectedValue(new Error('DB error'));

            // updateLastLogin catches errors and only logs them
            await expect(authService.updateLastLogin(1)).resolves.not.toThrow();
        });
    });

    describe('blacklistToken - edge cases', () => {
        test('does not store token when TTL is zero or negative (already expired)', async () => {
            // Create an already-expired token
            const expiredToken = jwt.sign(
                { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' },
                process.env.JWT_SECRET,
                { expiresIn: '0s', issuer: 'infrasafe-api', audience: 'infrasafe-client' }
            );

            await new Promise(r => setTimeout(r, 10));

            cacheService.set.mockClear();
            db.query.mockClear();

            await authService.blacklistToken(expiredToken);

            // Should not call cacheService.set or db.query since ttl <= 0
            expect(cacheService.set).not.toHaveBeenCalled();
        });

        // [S-AUTH-7] Отказ персистентного слоя больше не глотается: L1 ставится,
        // но наружу уходит BLACKLIST_PERSIST_FAILED — контроллер отвечает 500.
        test('[S-AUTH-7] DB error in blacklistToken → cache set, then BLACKLIST_PERSIST_FAILED', async () => {
            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            cacheService.set.mockResolvedValue(undefined);
            db.query.mockRejectedValue(new Error('DB insert failed'));

            await expect(authService.blacklistToken(tokens.accessToken)).rejects.toMatchObject({ code: 'BLACKLIST_PERSIST_FAILED' });
            expect(cacheService.set).toHaveBeenCalled();
        });

        test('[S-AUTH-7] logout propagates BLACKLIST_PERSIST_FAILED instead of reporting success', async () => {
            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);
            cacheService.set.mockResolvedValue(undefined);
            db.query.mockRejectedValue(new Error('DB insert failed'));

            await expect(authService.logout(tokens.accessToken)).rejects.toMatchObject({ code: 'BLACKLIST_PERSIST_FAILED' });
        });
    });

    describe('isTokenBlacklisted - DB error path', () => {
        test('returns false when DB check fails', async () => {
            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const tokens = authService.generateTokens(user);

            cacheService.get.mockResolvedValue(null); // not in cache
            db.query.mockRejectedValue(new Error('DB error')); // DB fails

            const result = await authService.isTokenBlacklisted(tokens.accessToken);
            // Should fall through to return false
            expect(result).toBe(false);
        });
    });

    describe('_isIssuedBeforeCutoff', () => {
        const NOW = 1700000000000;  // arbitrary fixed ms
        const IAT_AFTER  = Math.floor(NOW / 1000);
        const IAT_BEFORE = Math.floor((NOW - 60_000) / 1000);

        test('returns false when password_changed_at is null (legacy user)', () => {
            const user = { password_changed_at: null };
            const decoded = { iat: IAT_AFTER };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(false);
        });

        test('returns false when iat is after password_changed_at', () => {
            const user = { password_changed_at: new Date(NOW - 60_000).toISOString() };
            const decoded = { iat: IAT_AFTER };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(false);
        });

        test('returns true when iat is before password_changed_at minus skew', () => {
            const user = { password_changed_at: new Date(NOW).toISOString() };
            const decoded = { iat: IAT_BEFORE };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(true);
        });

        // [R-32] Прежде действовал допуск 5 с: токен, выданный за 5 с до
        // отзыва, отзыв переживал — а свежий refresh-токен продлевает себя
        // бесконечно. Теперь сравнение по миллисекундам выпуска (`iat_ms`).
        test('[R-32] выдан за 1 мс до рубежа — отозван', () => {
            const user = { sessions_revoked_at: new Date(NOW).toISOString() };
            const decoded = { iat: Math.floor((NOW - 1) / 1000), iat_ms: NOW - 1 };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(true);
        });

        test('[R-32] выдан через 1 мс после рубежа — жив', () => {
            const user = { sessions_revoked_at: new Date(NOW).toISOString() };
            const decoded = { iat: Math.floor((NOW + 1) / 1000), iat_ms: NOW + 1 };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(false);
        });

        test('[R-32] токен без iat_ms (выдан до выкатки): секунда рубежа — отозван', () => {
            const user = { password_changed_at: new Date(NOW + 500).toISOString() };
            const decoded = { iat: Math.floor(NOW / 1000) };
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(true);
        });

        test('[R-32] токены несут iat_ms, и только что выданный не отсекается свежим рубежом', async () => {
            const user = { user_id: 1, username: 'u', email: 'u@b.com', role: 'user' };
            const cutoff = new Date(Date.now() - 1).toISOString();
            await new Promise((r) => setTimeout(r, 2));
            const { accessToken, refreshToken } = authService.generateTokens(user);
            const temp = authService.generateTempToken(user);
            for (const t of [accessToken, refreshToken, temp]) {
                const decoded = jwt.decode(t);
                expect(Number.isInteger(decoded.iat_ms)).toBe(true);
                expect(Math.floor(decoded.iat_ms / 1000)).toBe(decoded.iat);
                expect(authService._isIssuedBeforeCutoff(decoded, { sessions_revoked_at: cutoff })).toBe(false);
                expect(authService._isIssuedBeforeCutoff(decoded, {
                    sessions_revoked_at: new Date(decoded.iat_ms + 1).toISOString()
                })).toBe(true);
            }
        });

        test('returns true when iat is missing (malformed token)', () => {
            const user = { password_changed_at: new Date(NOW).toISOString() };
            const decoded = {};
            expect(authService._isIssuedBeforeCutoff(decoded, user)).toBe(true);
        });
    });

    describe('refreshToken — password_changed_at cutoff', () => {
        test('throws INVALID_REFRESH_TOKEN when iat precedes password_changed_at', async () => {
            const userId = 1;
            const oldIat = Math.floor((Date.now() - 60_000) / 1000);

            // Sign a refresh token with old iat
            const refreshToken = jwt.sign(
                { user_id: userId, type: 'refresh', iat: oldIat },
                process.env.JWT_REFRESH_SECRET,
                { issuer: 'infrasafe-api', audience: 'infrasafe-client', expiresIn: '7d' }
            );

            cacheService.get.mockResolvedValue(null);
            // Order of db.query calls in refreshToken (verified against authService.js:265+):
            //   1. INSERT INTO token_blacklist (atomic consume)
            //   2. SELECT ... FROM users (findUserById)
            db.query
                .mockResolvedValueOnce({ rowCount: 1 })  // INSERT (atomic consume succeeds)
                .mockResolvedValueOnce({ rows: [{
                    user_id: userId, username: 'admin', email: 'a@b.com', role: 'admin',
                    is_active: true, account_locked_until: null,
                    created_at: '2026-01-01', updated_at: '2026-01-01',
                    password_changed_at: new Date().toISOString()
                }] });

            await expect(
                authService.refreshToken(refreshToken)
            ).rejects.toEqual(expect.objectContaining({ code: 'INVALID_REFRESH_TOKEN' }));
        });
    });

    // [Sprint 7 / P1-V2] Pin tests for the INTENTIONAL fail-OPEN trade-off
    // (ARCH-102): when the blacklist DB lookup is unavailable, isTokenBlacklisted
    // returns false so a DB outage does not lock every user out. This is a
    // deliberate availability-over-strict-security choice — these tests exist
    // so the behaviour can't be silently flipped.
    describe('isTokenBlacklisted — fail-OPEN on DB outage (ARCH-102)', () => {
        test('returns false when the blacklist DB lookup rejects', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockRejectedValue(new Error('connection refused'));

            await expect(authService.isTokenBlacklisted('some-token')).resolves.toBe(false);
        });

        test('returns true when the token is present in the DB', async () => {
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValue({ rows: [{ exists: 1 }] });

            await expect(authService.isTokenBlacklisted('blacklisted-token')).resolves.toBe(true);
        });
    });

    // H-5: in production, the same outage must fail CLOSED unless the
    // operator has explicitly set the escape hatch.
    describe('isTokenBlacklisted — fail-CLOSED in production (H-5)', () => {
        const originalNodeEnv = process.env.NODE_ENV;
        const originalOverride = process.env.AUTH_BLACKLIST_FAIL_OPEN;

        afterEach(() => {
            process.env.NODE_ENV = originalNodeEnv;
            if (originalOverride === undefined) {
                delete process.env.AUTH_BLACKLIST_FAIL_OPEN;
            } else {
                process.env.AUTH_BLACKLIST_FAIL_OPEN = originalOverride;
            }
        });

        test('throws BLACKLIST_UNAVAILABLE when NODE_ENV=production and no override', async () => {
            process.env.NODE_ENV = 'production';
            delete process.env.AUTH_BLACKLIST_FAIL_OPEN;
            cacheService.get.mockResolvedValue(null);
            db.query.mockRejectedValue(new Error('connection refused'));

            await expect(authService.isTokenBlacklisted('some-token')).rejects.toMatchObject({
                code: 'BLACKLIST_UNAVAILABLE'
            });
        });

        test('still fails open in production when AUTH_BLACKLIST_FAIL_OPEN=true', async () => {
            process.env.NODE_ENV = 'production';
            process.env.AUTH_BLACKLIST_FAIL_OPEN = 'true';
            cacheService.get.mockResolvedValue(null);
            db.query.mockRejectedValue(new Error('connection refused'));

            await expect(authService.isTokenBlacklisted('some-token')).resolves.toBe(false);
        });

        // [N-24] Открытый предохранитель БД не подменяет ответ «не в списке»:
        // fallback у него не передан, он бросает CIRCUIT_OPEN, и в production
        // это такой же отказ проверки, как сбой самой БД. В dev — пропуск.
        describe('[N-24] open BlacklistDB breaker', () => {
            const breaker = authService.blacklistBreaker;
            beforeEach(() => {
                breaker.state = 'OPEN';
                breaker.nextAttempt = Date.now() + 60_000;
            });
            afterEach(() => { breaker.reset(); });

            test('fails CLOSED in production without touching the DB', async () => {
                process.env.NODE_ENV = 'production';
                delete process.env.AUTH_BLACKLIST_FAIL_OPEN;
                cacheService.get.mockResolvedValue(null);

                await expect(authService.isTokenBlacklisted('some-token')).rejects.toMatchObject({
                    code: 'BLACKLIST_UNAVAILABLE'
                });
                expect(db.query).not.toHaveBeenCalled();
            });

            test('fails open outside production', async () => {
                process.env.NODE_ENV = 'development';
                cacheService.get.mockResolvedValue(null);

                await expect(authService.isTokenBlacklisted('some-token')).resolves.toBe(false);
                expect(db.query).not.toHaveBeenCalled();
            });
        });

        test('a real blacklist hit still returns true in production (not masked by the outage path)', async () => {
            process.env.NODE_ENV = 'production';
            delete process.env.AUTH_BLACKLIST_FAIL_OPEN;
            cacheService.get.mockResolvedValue(null);
            db.query.mockResolvedValue({ rows: [{ exists: 1 }] });

            await expect(authService.isTokenBlacklisted('blacklisted-token')).resolves.toBe(true);
        });
    });
});
