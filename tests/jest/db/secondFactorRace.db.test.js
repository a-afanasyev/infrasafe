/**
 * [U-14] Параллельный залп не обгоняет счётчик второго фактора и повторной
 * проверки пароля. Промах писался ПОСЛЕ сверки, поэтому пачка запросов успевала
 * свериться вся, прежде чем пятый промах ставил блокировку. Гонку видно только
 * на НАСТОЯЩЕМ Postgres.
 *
 * Запуск: npm run test:db.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'db-test-jwt-secret-not-for-production';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'db-test-refresh-secret-not-for-production';

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');

const db = require('../../../src/config/database');
const authController = require('../../../src/controllers/authController');
const authService = require('../../../src/services/authService');
const totpService = require('../../../src/services/totpService');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const repoFile = (rel) => fs.readFileSync(path.join(__dirname, '../../../', rel), 'utf8');
const [USERS_DDL] = repoFile('database/init/01_init_database.sql').match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\n\);/i);
const TOTP_COLUMNS = repoFile('database/init/04_totp_2fa.sql').match(/ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS [^;]+;/gi);

const VOLLEY = 20;
const PASSWORD = 'CorrectHorse9';
let userId;

const lockedUntil = async () => (await db.query('SELECT account_locked_until FROM users WHERE user_id = $1', [userId])).rows[0].account_locked_until;
const verify = async (code) => {
    const res = { cookie: jest.fn(), clearCookie: jest.fn(), json: jest.fn() };
    res.status = jest.fn(() => res);
    const next = jest.fn();
    await authController.verify2FA({ body: { code }, headers: {}, cookies: {}, tempUser: { user_id: userId, username: 'victim', role: 'admin' } }, res, next);
    expect(next).not.toHaveBeenCalled();
    return res.status.mock.calls[0]?.[0] ?? 200;
};

beforeAll(async () => {
    await db.init();
    await db.query('DROP TABLE IF EXISTS account_lockout');
    await db.query('DROP TABLE IF EXISTS users CASCADE');
    await db.query(USERS_DDL);
    for (const ddl of TOTP_COLUMNS) await db.query(ddl);
    await db.query(repoFile('database/migrations/016_password_changed_at.sql'));
    await db.query(repoFile('database/migrations/043_sessions_revoked_at.sql'));
    await db.query(repoFile('database/init/05_account_lockout.sql'));
}, 30000);

afterAll(async () => {
    await db.query('DROP TABLE IF EXISTS account_lockout');
    await db.query('DROP TABLE IF EXISTS users CASCADE');
    await db.close();
});

beforeEach(async () => {
    await db.query('DELETE FROM account_lockout');
    await db.query('DELETE FROM users');
    const { rows } = await db.query(
        `INSERT INTO users (username, email, password_hash, role, is_active)
         VALUES ('victim', 'victim@example.com', $1, 'admin', true) RETURNING user_id`,
        [bcrypt.hashSync(PASSWORD, 4)]
    );
    userId = rows[0].user_id;
});
afterEach(() => jest.restoreAllMocks());

// Сверка кода с чтением БД, как у настоящей, — иначе залп не параллелен.
const stubTotp = () => jest.spyOn(totpService, 'verifyCode').mockImplementation(async (_id, code) => {
    await db.query('SELECT pg_sleep(0.02)');
    return { valid: code === 'good' };
});

describe('[U-14] второй фактор', () => {
    test('залп неверных кодов: сверяется не больше порога, учётная запись заперта', async () => {
        const totp = stubTotp();
        const codes = await Promise.all(Array.from({ length: VOLLEY }, () => verify('bad')));

        expect(codes.every((c) => c === 401)).toBe(true);
        expect(totp.mock.calls.length).toBeLessThanOrEqual(authService.maxLoginAttempts);
        expect((await lockedUntil()).getTime()).toBeGreaterThan(Date.now());
    });

    test('верный код пятой попыткой проходит и блокировки не оставляет', async () => {
        stubTotp();
        for (let i = 0; i < 4; i++) expect(await verify('bad')).toBe(401);

        expect(await verify('good')).toBe(200);
        expect(await lockedUntil()).toBeNull();
        expect((await db.query('SELECT 1 FROM account_lockout')).rowCount).toBe(0);
    });
});

describe('[U-14] повторная проверка пароля', () => {
    test('залп неверных паролей: сверяется не больше порога, учётная запись заперта', async () => {
        const results = await Promise.allSettled(
            Array.from({ length: VOLLEY }, () => authService.verifyReauthPassword(userId, 'WrongPass1'))
        );

        expect(results.filter((r) => r.status === 'fulfilled').length).toBeLessThanOrEqual(authService.maxLoginAttempts);
        for (const r of results.filter((x) => x.status === 'rejected')) expect(r.reason.code).toBe('ACCOUNT_LOCKED');
        expect((await lockedUntil()).getTime()).toBeGreaterThan(Date.now());
    });

    test('верный пароль пятой попыткой проходит и блокировки не оставляет', async () => {
        for (let i = 0; i < 4; i++) await authService.verifyReauthPassword(userId, 'WrongPass1');

        await expect(authService.verifyReauthPassword(userId, PASSWORD)).resolves.toEqual({ ok: true });
        expect(await lockedUntil()).toBeNull();
    });
});
