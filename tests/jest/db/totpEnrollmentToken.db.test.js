/**
 * [S-AUTH-6] Ключ подключения 2FA — против НАСТОЯЩЕГО Postgres.
 *
 * Без ключа знания пароля хватало, чтобы занять 2FA администратора раньше
 * владельца. Теперь setup-2fa/confirm-2fa требуют одноразовый ключ из CLI;
 * промахи ключа запирают ИСТОЧНИК, а не учётную запись; выдача ключа снимает
 * начатую настройку и блокировки. Срок, сверка, погашение и счётчики живут в
 * SQL — проверять их на моке бессмысленно.
 *
 * Цепочка целиком: настоящие контроллеры authController.setup2FA/confirm2FA,
 * totpService, User, authService и AccountLockout, CLI-функция issueAndUnlock.
 * Подменён только temp-токен (req.tempUser) — его проверка не предмет теста;
 * источник задаётся X-Forwarded-For (trust proxy).
 *
 * Запуск: npm run test:db.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'db-test-jwt-secret-not-for-production';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'db-test-refresh-secret-not-for-production';

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const otplib = require('otplib');

const db = require('../../../src/config/database');
const totpService = require('../../../src/services/totpService');
const authController = require('../../../src/controllers/authController');
const errorHandler = require('../../../src/middleware/errorHandler');
const cacheService = require('../../../src/services/cacheService');
const { issueAndUnlock } = require('../../../src/cli/issue-2fa-enrollment');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(
        `[db-test] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу. ` +
        'Задайте DB_NAME с "test" в имени (в CI это infrasafe_test).'
    );
}

const repoFile = (rel) => fs.readFileSync(path.join(__dirname, '../../../', rel), 'utf8');
const USERS_DDL = repoFile('database/init/01_init_database.sql')
    .match(/CREATE TABLE IF NOT EXISTS users \([\s\S]*?\n\);/i);
if (!USERS_DDL) throw new Error('Не найден CREATE TABLE для users в 01_init_database.sql');
const TOTP_COLUMNS = repoFile('database/init/04_totp_2fa.sql')
    .match(/ALTER TABLE users\s+ADD COLUMN IF NOT EXISTS [^;]+;/gi) || [];

let user;
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use((req, _res, next) => { req.tempUser = user; next(); });
app.post('/setup', authController.setup2FA);
app.post('/confirm', authController.confirm2FA);
app.post('/verify', authController.verify2FA);
app.use(errorHandler);

const A = '203.0.113.10';
const B = '198.51.100.20';
const setup = (body = {}, ip = A) => request(app).post('/setup').set('X-Forwarded-For', ip).send(body);
const confirm = (body, ip = A) => request(app).post('/confirm').set('X-Forwarded-For', ip).send(body);
const row = async () => (await db.query(
    `SELECT totp_enabled, totp_secret, totp_enrollment_token_hash, totp_enrollment_expires_at,
            account_locked_until FROM users WHERE user_id = $1`, [user.user_id])).rows[0];
const twoFaMisses = async () => (await db.query(
    'SELECT failed_attempts FROM account_lockout WHERE login = $1', [`2fa:user:${user.user_id}`])).rows[0]?.failed_attempts ?? 0;
// Промахи ключа по источнику: `src:<источник>|enroll:uid:<id>`.
const enrollMisses = async (ip = A) => (await db.query(
    'SELECT failed_attempts FROM account_lockout WHERE login LIKE $1',
    [`src:${ip}%|enroll:uid:${user.user_id}`])).rows[0]?.failed_attempts ?? 0;

beforeAll(async () => {
    await db.init();
    await db.query('DROP TABLE IF EXISTS account_lockout');
    await db.query('DROP TABLE IF EXISTS users CASCADE');
    await db.query(USERS_DDL[0]);
    for (const ddl of TOTP_COLUMNS) await db.query(ddl);
    await db.query(repoFile('database/migrations/043_sessions_revoked_at.sql'));
    await db.query(repoFile('database/init/05_account_lockout.sql'));
    await db.query(repoFile('database/migrations/051_totp_enrollment_token.sql'));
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
         VALUES ('owner', 'owner@example.com', 'x', 'admin', true) RETURNING user_id, username, role`);
    user = rows[0];
});

describe('[S-AUTH-6] issueEnrollmentToken', () => {
    test('хранит только хэш и срок ~24 ч; сам ключ в базе не лежит', async () => {
        const issued = await totpService.issueEnrollmentToken('owner');
        expect(issued.token).toMatch(/^[0-9a-f]{32}$/);
        const r = await row();
        expect(r.totp_enrollment_token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(r.totp_enrollment_token_hash).not.toContain(issued.token);
        const hours = (new Date(r.totp_enrollment_expires_at) - Date.now()) / 3600e3;
        expect(hours).toBeGreaterThan(23.9);
        expect(hours).toBeLessThanOrEqual(24);
    });

    test('аккаунту с включённой 2FA ключ не выдаётся; неизвестный логин → null', async () => {
        await db.query('UPDATE users SET totp_enabled = true WHERE user_id = $1', [user.user_id]);
        await expect(totpService.issueEnrollmentToken('owner')).resolves.toBeNull();
        await expect(totpService.issueEnrollmentToken('nobody')).resolves.toBeNull();
        expect((await row()).totp_enrollment_token_hash).toBeNull();
    });

    test('повторная выдача заменяет прежний ключ', async () => {
        const first = await totpService.issueEnrollmentToken('owner');
        await totpService.issueEnrollmentToken('owner');
        expect((await setup({ enrollmentToken: first.token })).status).toBe(403);
    });
});

describe('[S-AUTH-6] setup-2fa / confirm-2fa требуют ключ', () => {
    test('без ключа → 400, секрет не выдаётся и не пишется, промах не считается', async () => {
        await totpService.issueEnrollmentToken('owner');
        const res = await setup();
        expect(res.status).toBe(400);
        expect(res.body).not.toHaveProperty('secret');
        expect((await row()).totp_secret).toBeNull();
        expect(await enrollMisses()).toBe(0);
    });

    test('неверный ключ → 403, промах засчитан ИСТОЧНИКУ, не учётной записи', async () => {
        await totpService.issueEnrollmentToken('owner');
        const res = await setup({ enrollmentToken: 'f'.repeat(32) });
        expect(res.status).toBe(403);
        expect(res.body).not.toHaveProperty('secret');
        expect(await enrollMisses(A)).toBe(1);
        expect(await twoFaMisses()).toBe(0);
    });

    test('пять неверных ключей запирают только этот источник; владелец с другого входит', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        for (let i = 0; i < 5; i++) expect((await setup({ enrollmentToken: `bad-${i}` }, A)).status).toBe(403);

        // Источник A заперт — даже верный ключ с него не проходит.
        expect((await setup({ enrollmentToken: token }, A)).status).toBe(403);
        // Учётная запись не заперта, владелец с B подключает 2FA.
        expect((await row()).account_locked_until).toBeNull();
        const s = await setup({ enrollmentToken: token }, B);
        expect(s.status).toBe(200);
        const code = String(otplib.generateSync({ secret: s.body.secret }));
        expect((await confirm({ code, enrollmentToken: token }, B)).status).toBe(200);
        expect(await enrollMisses(B)).toBe(0);
    });

    test('ключ не выдавался вовсе → 403', async () => {
        expect((await setup({ enrollmentToken: 'a'.repeat(32) })).status).toBe(403);
    });

    test('истёкший ключ → 403 и на setup, и на confirm', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        const ok = await setup({ enrollmentToken: token });
        expect(ok.status).toBe(200);
        await db.query(`UPDATE users SET totp_enrollment_expires_at = NOW() - interval '1 second' WHERE user_id = $1`, [user.user_id]);

        expect((await setup({ enrollmentToken: token })).status).toBe(403);
        const code = String(otplib.generateSync({ secret: ok.body.secret }));
        expect((await confirm({ code, enrollmentToken: token })).status).toBe(403);
        expect((await row()).totp_enabled).toBe(false);
    });

    test('верный ключ → 2FA включена, ключ погашен; повторно им не подключиться', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        const s = await setup({ enrollmentToken: token });
        expect(s.status).toBe(200);

        const code = String(otplib.generateSync({ secret: s.body.secret }));
        const c = await confirm({ code, enrollmentToken: token });
        expect(c.status).toBe(200);
        expect(Array.isArray(c.body.recoveryCodes)).toBe(true);

        const r = await row();
        expect(r.totp_enabled).toBe(true);
        expect(r.totp_enrollment_token_hash).toBeNull();
        expect(r.totp_enrollment_expires_at).toBeNull();

        // Сброс 2FA (как reset-2fa без выдачи ключа) — старый ключ уже погашен.
        await db.query('UPDATE users SET totp_enabled = false, totp_secret = NULL WHERE user_id = $1', [user.user_id]);
        expect((await setup({ enrollmentToken: token })).status).toBe(403);
    });

    test('confirm без ключа → 400, 2FA не включена', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        const s = await setup({ enrollmentToken: token });
        const code = String(otplib.generateSync({ secret: s.body.secret }));
        expect((await confirm({ code })).status).toBe(400);
        expect((await row()).totp_enabled).toBe(false);
    });

    test('аккаунт с включённой 2FA: setup по-прежнему 409, ключ не спрашивается (A-01)', async () => {
        await db.query('UPDATE users SET totp_enabled = true, totp_secret = $2 WHERE user_id = $1', [user.user_id, 'enc']);
        expect((await setup()).status).toBe(409);
        expect((await setup({ enrollmentToken: 'a'.repeat(32) })).status).toBe(409);
        expect(await enrollMisses()).toBe(0);
        expect(await twoFaMisses()).toBe(0);
    });
});

describe('[S-AUTH-6] выдача ключа сбрасывает начатую настройку и снимает блокировки', () => {
    test('секрет, полученный до выдачи ключа, не «продолжается»: setup выдаёт ДРУГОЙ секрет', async () => {
        // Посторонний начал настройку до выкатки (тогда ключ не требовался).
        const attacker = await totpService.issueEnrollmentToken('owner');
        const theirs = await setup({ enrollmentToken: attacker.token });
        expect((await row()).totp_secret).not.toBeNull();
        await cacheService.set(`totp:setup:recovery:${user.user_id}`, ['AAAA-BBBB'], { ttl: 900 });

        const issued = await issueAndUnlock('owner');
        expect((await row()).totp_secret).toBeNull();
        expect(await cacheService.get(`totp:setup:recovery:${user.user_id}`)).toBeNull();

        const mine = await setup({ enrollmentToken: issued.token }, B);
        expect(mine.status).toBe(200);
        expect(mine.body.secret).not.toBe(theirs.body.secret);
    });

    test('снимает users.account_locked_until, счётчик 2FA и счётчики ключа со всех источников', async () => {
        const first = await totpService.issueEnrollmentToken('owner');
        for (let i = 0; i < 6; i++) await setup({ enrollmentToken: `bad-${i}` }, A);
        await db.query(`UPDATE users SET account_locked_until = NOW() + interval '10 minutes' WHERE user_id = $1`, [user.user_id]);
        await db.query(`INSERT INTO account_lockout (login, failed_attempts) VALUES ($1, 5)`, [`2fa:user:${user.user_id}`]);
        await db.query(`INSERT INTO account_lockout (login, failed_attempts) VALUES ('src:x|uid:${user.user_id}', 3)`);

        const issued = await issueAndUnlock('owner');

        expect(issued.user.was_locked_until).not.toBeNull();
        // Отчёт CLI: сколько счётчиков снято (2FA учётной записи + ключ с A).
        expect(issued.cleared).toEqual({ twoFaCounter: 1, enrollmentSources: 1 });
        expect((await row()).account_locked_until).toBeNull();
        expect(await twoFaMisses()).toBe(0);
        expect(await enrollMisses(A)).toBe(0);
        // Парольный счётчик источника — чужой, не трогается.
        const { rows } = await db.query(`SELECT 1 FROM account_lockout WHERE login = 'src:x|uid:${user.user_id}'`);
        expect(rows).toHaveLength(1);
        expect((await setup({ enrollmentToken: issued.token }, A)).status).toBe(200);
        expect(first.token).not.toBe(issued.token);
    });

    test('незаблокированная учётная запись → was_locked_until = null', async () => {
        const issued = await issueAndUnlock('owner');
        expect(issued.user.was_locked_until).toBeNull();
        expect(issued.cleared).toEqual({ twoFaCounter: 0, enrollmentSources: 0 });
    });
});

describe('[S-AUTH-6] двойной confirm не стоит владельцу промаха', () => {
    test('второй confirm после включения 2FA → 409, счётчики не тронуты', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        const s = await setup({ enrollmentToken: token });
        const code = String(otplib.generateSync({ secret: s.body.secret }));
        expect((await confirm({ code, enrollmentToken: token })).status).toBe(200);

        const again = await confirm({ code, enrollmentToken: token });
        expect(again.status).toBe(409);
        expect(await enrollMisses(A)).toBe(0);
        expect(await twoFaMisses()).toBe(0);
    });

    test('неверный TOTP-код при верном ключе — не промах ключа', async () => {
        const { token } = await totpService.issueEnrollmentToken('owner');
        await setup({ enrollmentToken: token });
        expect((await confirm({ code: '000000', enrollmentToken: token })).status).toBe(400);
        expect(await enrollMisses(A)).toBe(0);
    });
});

describe('verify-2fa для учётной записи без включённой 2FA', () => {
    test('→ 400 в каноническом конверте, не 500; промахов не прибавляет', async () => {
        const res = await request(app).post('/verify').send({ code: '123456' });
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ success: false, error: { status: 400 } });
        expect(res.body.error.message).toMatch(/2FA is not enabled/);
        expect(await twoFaMisses()).toBe(0);
    });
});
