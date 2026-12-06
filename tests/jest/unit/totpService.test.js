/**
 * Phase 8 — dedicated totpService unit tests (TEST-001, TEST-003).
 *
 * Before this file, totpService — 245 LoC of security-critical crypto and
 * state — was covered only indirectly through integration tests.
 * phase1-2fa-hardening.test.js exercises a subset of the hardening paths
 * (HKDF, anti-replay) but does not cover the module's public surface end
 * to end.
 *
 * The TOTP_ENCRYPTION_KEY is set before requiring the module so the
 * key-derivation check does not throw. `crypto` is intentionally NOT mocked
 * — we verify real HKDF + AES-256-GCM behavior, not mocks.
 */

// TOTP_ENCRYPTION_KEY must be ≥ 32 chars (HKDF check). Use a deterministic
// value so hkdfSync produces the same derived key across test runs.
process.env.TOTP_ENCRYPTION_KEY = 'totp-test-key-that-is-at-least-32-bytes-long-123456';

jest.mock('../../../src/config/database', () => ({ query: jest.fn() }));
// [N-38] Настоящий bcrypt, но не дороже 4 раундов: с продовыми 12 тесты
// упирались в таймаут под нагрузкой полного прогона.
jest.mock('bcrypt', () => require('../helpers/fastBcrypt'));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(),
}));
jest.mock('../../../src/services/cacheService', () => ({
    invalidate: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('qrcode', () => ({
    toDataURL: jest.fn().mockResolvedValue('data:image/png;base64,MOCK'),
}));

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const otplib = require('otplib');
const db = require('../../../src/config/database');
const cacheService = require('../../../src/services/cacheService');
const totpService = require('../../../src/services/totpService');
const User = require('../../../src/models/User');

// [S-AUTH-6] Ключ подключения 2FA здесь принят заранее: сверка, срок и
// погашение проверяются на живой базе (tests/jest/db/totpEnrollmentToken.db.test.js).
const ENROLL = 'e'.repeat(32);
const ENROLL_STATE = { token_hash: require('crypto').createHash('sha256').update(ENROLL).digest('hex'), active: true };

// [A-11] Уникальный шестизначный код на вызов: verifyCode отбивает всё, что не
// похоже на TOTP или на XXXX-XXXX, ещё до обращения к библиотеке, а
// anti-replay требует, чтобы соседние тесты не переиспользовали одно значение.
let sixDigitsCounterSeed = 100000;
const sixDigits = () => String(sixDigitsCounterSeed++).slice(-6).padStart(6, '0');

// [N-38] `clearAllMocks` в блоках ниже не снимает очередь `mockResolvedValueOnce`:
// тест, упавший посреди сценария, оставлял свои ответы БД следующему, и одно
// падение превращалось в каскад. Сброс здесь идёт раньше блочных beforeEach.
beforeEach(() => {
    db.query.mockReset();
    jest.spyOn(User, 'getEnrollmentToken').mockResolvedValue(ENROLL_STATE);
});

describe('totpService — encryption primitives', () => {
    beforeEach(() => jest.clearAllMocks());

    test('encrypt/decrypt round-trip preserves plaintext', () => {
        const plaintext = 'JBSWY3DPEHPK3PXPKNSWG5LNMNWGC3LPNI';
        const encrypted = totpService.encrypt(plaintext);
        const decrypted = totpService.decrypt(encrypted);
        expect(decrypted).toBe(plaintext);
    });

    test('encrypt output format is "iv:authTag:ciphertext" (hex)', () => {
        const encrypted = totpService.encrypt('secret');
        const parts = encrypted.split(':');
        expect(parts).toHaveLength(3);
        // iv: 16 bytes → 32 hex chars
        expect(parts[0]).toMatch(/^[0-9a-f]{32}$/);
        // authTag: 16 bytes → 32 hex chars
        expect(parts[1]).toMatch(/^[0-9a-f]{32}$/);
        // ciphertext: at least 1 hex pair
        expect(parts[2]).toMatch(/^[0-9a-f]+$/);
    });

    test('decrypt fails on tampered ciphertext (GCM auth check)', () => {
        const encrypted = totpService.encrypt('secret');
        const [iv, tag, ct] = encrypted.split(':');
        // Flip one ciphertext byte
        const flipped = `${iv}:${tag}:${ct.slice(0, -2)}${ct.slice(-2) === 'ff' ? '00' : 'ff'}`;
        expect(() => totpService.decrypt(flipped)).toThrow();
    });

    // [S-INJ-7] Без authTagLength GCM принимает префикс настоящего тега (4–15
    // байт) — подделка становится в 2^96 раз дешевле.
    test.each([4, 8, 12, 15])('decrypt отвергает тег, усечённый до %i байт', (bytes) => {
        const [iv, tag, ct] = totpService.encrypt('secret').split(':');
        expect(() => totpService.decrypt(`${iv}:${tag.slice(0, bytes * 2)}:${ct}`)).toThrow();
    });

    test('different encrypt() calls produce different IVs (non-deterministic)', () => {
        const a = totpService.encrypt('x');
        const b = totpService.encrypt('x');
        expect(a).not.toBe(b);
        expect(a.split(':')[0]).not.toBe(b.split(':')[0]);
    });
});

describe('totpService — HKDF key derivation (SEC-104)', () => {
    test('derived key differs from raw SHA-256 of TOTP_ENCRYPTION_KEY', () => {
        // Round-trip only works because encryption uses HKDF-derived key.
        // A test against the pre-hardening SHA-256 derivation should NOT
        // decrypt successfully — guards against regression back to sha256.
        const key = process.env.TOTP_ENCRYPTION_KEY;
        const encrypted = totpService.encrypt('hello');
        const [ivHex, tagHex, ctHex] = encrypted.split(':');

        const sha256Key = crypto.createHash('sha256').update(key).digest();
        const iv = Buffer.from(ivHex, 'hex');
        const tag = Buffer.from(tagHex, 'hex');
        const decipher = crypto.createDecipheriv('aes-256-gcm', sha256Key, iv);
        decipher.setAuthTag(tag);
        expect(() => {
            decipher.update(Buffer.from(ctHex, 'hex'));
            decipher.final();
        }).toThrow();
    });
});

describe('totpService — recovery codes', () => {
    // [S-AUTH-5] 64 бита на код (было 32 — randomBytes(4)).
    test('generateRecoveryCodes returns 8 codes in XXXX-XXXX-XXXX-XXXX format', () => {
        const codes = totpService.generateRecoveryCodes();
        expect(codes).toHaveLength(8);
        for (const code of codes) {
            expect(code).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
        }
    });

    test('generateRecoveryCodes produces unique codes per call', () => {
        const a = totpService.generateRecoveryCodes();
        const b = totpService.generateRecoveryCodes();
        expect(a).not.toEqual(b);
    });

    test('[N-38] сервис просит продовую стоимость bcrypt — 12 раундов', async () => {
        const { requestedRounds } = require('../helpers/fastBcrypt');
        requestedRounds.length = 0;

        await totpService.hashRecoveryCodes(['ABCD-1234']);

        // Обёртка тестов хэширует дешевле, но то, что просит сервис, — прод.
        expect(requestedRounds).toEqual([12]);
    });

    test('hashRecoveryCodes returns bcrypt hashes (60-char $2b$… strings)', async () => {
        const hashed = await totpService.hashRecoveryCodes(['ABCD-1234']);
        expect(hashed).toHaveLength(1);
        expect(hashed[0]).toMatch(/^\$2b\$/);
        await expect(bcrypt.compare('ABCD-1234', hashed[0])).resolves.toBe(true);
    });
});

describe('totpService — generateSetup', () => {
    beforeEach(() => jest.clearAllMocks());

    test('stores encrypted secret and hashed recovery codes', async () => {
        // First call: SELECT for pending-secret check (no existing row state)
        // Second call: UPDATE users SET ...
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        const result = await totpService.generateSetup(42, 'alice', ENROLL);

        expect(result.qrCodeUrl).toMatch(/^data:image\/png;base64,/);
        expect(typeof result.secret).toBe('string');
        // [M-4-contract] Открытые коды из generateSetup не возвращаются вовсе:
        // наружу они уходят один раз на confirmSetup, а до того живут только
        // в кэше. Возврат из setup был бы соблазном снова отдать их в HTTP.
        expect(result).not.toHaveProperty('recoveryCodes');

        const [sql, params] = db.query.mock.calls[1];
        // [A-01] Условие `totp_enabled = false` — часть запроса: без него запись
        // поверх включённой 2FA проходит, и на этом держался обход второго
        // фактора. Поведение под настоящим Postgres проверяет
        // tests/jest/db/totpSecretGuard.db.test.js — здесь закреплена форма.
        expect(sql).toMatch(/UPDATE users SET totp_secret = \$1, recovery_codes = \$2/);
        expect(sql).toMatch(/WHERE user_id = \$3 AND totp_enabled = false/);
        // Encrypted secret → iv:tag:ct
        expect(params[0]).toMatch(/^[0-9a-f]+:[0-9a-f]+:[0-9a-f]+$/);
        const recoveryHashed = JSON.parse(params[1]);
        expect(recoveryHashed).toHaveLength(8);
        expect(recoveryHashed[0]).toMatch(/^\$2b\$/);
        expect(params[2]).toBe(42);
    });

    test('invalidates auth user cache after UPDATE (Phase 7.2)', async () => {
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        await totpService.generateSetup(99, 'bob', ENROLL);
        expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:99');
    });

    test('throws "User not found" when user row missing', async () => {
        db.query.mockResolvedValueOnce({ rows: [] });
        await expect(totpService.generateSetup(404, 'ghost', ENROLL))
            .rejects.toThrow('User not found');
    });
});

describe('totpService — generateSetup idempotency', () => {
    beforeEach(() => jest.clearAllMocks());

    test('pending setup returns the SAME secret on second call (QR stable)', async () => {
        // First generateSetup: no prior secret → mint new
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        const first = await totpService.generateSetup(77, 'carol', ENROLL);

        // Second generateSetup: prior encrypted secret present, still not enabled
        // → must reuse the SAME plaintext secret (otherwise user-perceived "different OTPs" bug)
        const encryptedPending = totpService.encrypt(first.secret);
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedPending, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        const second = await totpService.generateSetup(77, 'carol', ENROLL);

        expect(second.secret).toBe(first.secret);
    });

    // [M-4-contract] generateSetup больше не возвращает открытые коды, поэтому
    // стабильность набора наблюдаем там, где он реально живёт до confirm'а —
    // в аргументах cacheService.set (plaintext-депозит для confirmSetup).
    const cachedSet = (userId, nth) =>
        cacheService.set.mock.calls.filter(c => c[0] === `totp:setup:recovery:${userId}`)[nth][1];

    test('recovery codes are STABLE on resume when cache hits (SEC-28)', async () => {
        // SEC-28: re-issuing setup within one session (e.g. QR-page refresh)
        // must NOT rotate recovery codes — a user who saved the first set would
        // silently lose them. The pending plaintext set is reused from cache.
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        const first = await totpService.generateSetup(78, 'dave', ENROLL);
        const firstSet = cachedSet(78, 0);

        const encryptedPending = totpService.encrypt(first.secret);
        cacheService.get.mockResolvedValueOnce(firstSet); // cache hit on resume
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedPending, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        await totpService.generateSetup(78, 'dave', ENROLL);

        expect(cachedSet(78, 1)).toEqual(firstSet);
        expect(firstSet).toHaveLength(8);
    });

    test('caches plaintext recovery codes for the setup window (SEC-28)', async () => {
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        await totpService.generateSetup(81, 'frank', ENROLL);

        expect(cacheService.set).toHaveBeenCalledWith(
            'totp:setup:recovery:81',
            expect.arrayContaining([expect.stringMatching(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/)]),
            expect.objectContaining({ ttl: expect.any(Number) })
        );
        expect(cachedSet(81, 0)).toHaveLength(8);
    });

    test('resume with cache MISS mints a fresh set (graceful fallback, SEC-28)', async () => {
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: null, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        const first = await totpService.generateSetup(83, 'grace', ENROLL);

        const encryptedPending = totpService.encrypt(first.secret);
        cacheService.get.mockResolvedValueOnce(null); // cache expired / restart
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedPending, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [] });
        await totpService.generateSetup(83, 'grace', ENROLL);

        expect(cachedSet(83, 1)).not.toEqual(cachedSet(83, 0));
        expect(cachedSet(83, 1)).toHaveLength(8);
    });

    test('[A-01] при ВКЛЮЧЁННОЙ 2FA setup отказывает, а не выдаёт новый секрет', async () => {
        // Здесь стоял тест с обратным утверждением: «after 2FA is enabled, a new
        // generateSetup call mints a FRESH secret», оправданный в комментарии
        // сценарием «после admin reset 2FA». Такого сценария в коде НЕТ:
        // админского сброса нет вовсе, а `totpService.disable` админам прямо
        // запрещает снимать 2FA. Зато выдача нового секрета включённому
        // аккаунту была достижима снаружи: `/auth/setup-2fa` принимает
        // tempToken, который выдаётся после ввода ОДНОГО пароля, а
        // `setTotpSecret` не трогал `totp_enabled` — дальше `verify-2fa`
        // пускал по свежему OTP. Это и есть обход второго фактора (A-01).
        //
        // Легитимный путь сброса теперь один — `src/cli/reset-2fa.js`.
        const oldEncrypted = totpService.encrypt('OLDSECRETBASE32');
        db.query.mockResolvedValueOnce({ rows: [{ totp_secret: oldEncrypted, totp_enabled: true }] });

        await expect(totpService.generateSetup(79, 'erin', ENROLL))
            .rejects.toMatchObject({ statusCode: 409 });

        // И ничего не записано: единственный запрос — чтение состояния.
        expect(db.query).toHaveBeenCalledTimes(1);
    });
});

describe('totpService — confirmSetup', () => {
    let realVerify;
    beforeEach(() => {
        jest.clearAllMocks();
        realVerify = otplib.verifySync;
    });
    afterEach(() => { otplib.verifySync = realVerify; });

    test('enables 2FA when code is valid and not replayed', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedSecret, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [], rowCount: 1 });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        // [M-4] confirmSetup теперь ВОЗВРАЩАЕТ коды восстановления: это
        // единственный момент, когда их показывают, — 2FA уже включена и
        // человек доказал, что аутентификатор у него в руках.
        const codes = await totpService.confirmSetup(1, '123456', ENROLL);
        expect(Array.isArray(codes)).toBe(true);
        expect(codes.length).toBeGreaterThan(0);

        const enableCall = db.query.mock.calls[1];
        expect(enableCall[0]).toMatch(/UPDATE users SET totp_enabled = true/);
        // [S-AUTH-6] Включение гасит ключ подключения тем же UPDATE.
        expect(enableCall[0]).toMatch(/totp_enrollment_token_hash = \$2/);
        expect(enableCall[1]).toEqual([1, ENROLL_STATE.token_hash]);
        expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:1');
    });

    test('clears the pending recovery-code cache once 2FA is enabled (SEC-28)', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedSecret, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [], rowCount: 1 });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        // [N-19] Шестизначный код: confirmSetup, как и verifyCode, отсекает
        // мусорный формат ДО otplib — прежняя строка проходила лишь потому, что
        // verifySync подменена и принимает что угодно (форма A-11).
        await totpService.confirmSetup(82, sixDigits(), ENROLL);

        expect(cacheService.invalidate).toHaveBeenCalledWith('totp:setup:recovery:82');
    });

    test('throws "Invalid TOTP code" on bad code', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query.mockResolvedValue({ rows: [{ totp_secret: encryptedSecret, totp_enabled: false }] });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: false });

        await expect(totpService.confirmSetup(2, '000000', ENROLL)).rejects.toThrow('Invalid TOTP code');
    });

    test('throws "User not found" when row missing', async () => {
        db.query.mockResolvedValue({ rows: [] });
        await expect(totpService.confirmSetup(999, '123456', ENROLL)).rejects.toThrow('User not found');
    });

    test('throws "2FA is already enabled" when user already set up', async () => {
        const encryptedSecret = totpService.encrypt('X');
        db.query.mockResolvedValue({ rows: [{ totp_secret: encryptedSecret, totp_enabled: true }] });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        await expect(totpService.confirmSetup(3, '111111', ENROLL)).rejects.toThrow('2FA is already enabled');
    });

    test('throws "2FA setup not initiated" when totp_secret null', async () => {
        db.query.mockResolvedValue({ rows: [{ totp_secret: null, totp_enabled: false }] });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        await expect(totpService.confirmSetup(4, '111111', ENROLL)).rejects.toThrow('2FA setup not initiated');
    });

    test('anti-replay: same (userId, code) rejected via "TOTP code already used"', async () => {
        // confirmSetup uses markCodeUsed(userId, code). Two different users
        // can present the same code, but the same user cannot within 60 s.
        // Use fresh userIds each test run to avoid polluting the in-memory map.
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });
        const userA = 700 + Math.floor(Math.random() * 1000);
        const code = sixDigits();

        // First call succeeds
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedSecret, totp_enabled: false }] })
            .mockResolvedValueOnce({ rows: [], rowCount: 1 });
        // [M-4] Возврат — массив кодов, а не true; тест здесь про анти-реплей,
        // поэтому проверяем лишь то, что первый вызов прошёл.
        await expect(totpService.confirmSetup(userA, code, ENROLL)).resolves.toEqual(expect.any(Array));

        // Second call: same user + same code. confirmSetup will re-read the
        // row (we return totp_enabled=false again — simulating a caller that
        // retried before the UPDATE landed). markCodeUsed should catch it.
        db.query
            .mockResolvedValueOnce({ rows: [{ totp_secret: encryptedSecret, totp_enabled: false }] });
        await expect(totpService.confirmSetup(userA, code, ENROLL))
            .rejects.toThrow('TOTP code already used');
    });
});

describe('totpService — verifyCode', () => {
    let realVerify;
    beforeEach(() => {
        jest.clearAllMocks();
        realVerify = otplib.verifySync;
    });
    afterEach(() => { otplib.verifySync = realVerify; });

    test('accepts valid TOTP code when 2FA enabled', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        // [A-11] Код обязан быть ШЕСТИЗНАЧНЫМ: verifyCode теперь выбирает ветку
        // по формату, а настоящая otplib на произвольной строке бросает
        // исключение. Прежние значения вроде 'fresh-code-<ts>' проходили только
        // потому, что verifySync была подменена и принимала что угодно.
        const result = await totpService.verifyCode(10, sixDigits());
        expect(result).toEqual({ valid: true, method: 'totp' });
    });

    test('rejects code replay — second use returns code_already_used', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        const uniqueCode = sixDigits();   // [A-11] формат обязателен
        const first = await totpService.verifyCode(11, uniqueCode);
        const second = await totpService.verifyCode(11, uniqueCode);
        expect(first).toEqual({ valid: true, method: 'totp' });
        expect(second).toEqual({ valid: false, reason: 'code_already_used' });
    });

    // [S-AUTH-5] Коды, выданные до перехода на 64 бита (XXXX-XXXX), остаются
    // действительными: хранится bcrypt-хэш, и формат проверяется только на входе.
    test.each([
        ['прежний формат XXXX-XXXX', 'ABCD-EF12'],
        ['новый формат XXXX-XXXX-XXXX-XXXX', 'ABCD-EF12-3456-7890'],
        ['новый формат строчными', 'abcd-ef12-3456-7890'],
    ])('accepts recovery code (%s) and removes it (single-use)', async (_label, recoveryCode) => {
        const encryptedSecret = totpService.encrypt('X');
        const hashed = await bcrypt.hash(recoveryCode.toUpperCase(), 4);
        db.query
            .mockResolvedValueOnce({
                rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [hashed] }],
            })
            // [N-18] Погашение условное: строка обновлена — код наш.
            .mockResolvedValueOnce({ rows: [], rowCount: 1 });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: false });

        const result = await totpService.verifyCode(12, recoveryCode);
        expect(result).toEqual({ valid: true, method: 'recovery' });

        const updateCall = db.query.mock.calls[1];
        expect(updateCall[0]).toMatch(/UPDATE users SET recovery_codes = \$1/);
        // [N-18] Пишем, только если набор тот же, что прочитали.
        expect(updateCall[0]).toMatch(/recovery_codes = \$3::jsonb/);
        expect(JSON.parse(updateCall[1][0])).toEqual([]);
        expect(JSON.parse(updateCall[1][2])).toEqual([hashed]);
        expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:12');
    });

    test.each([
        'ABCD-EF12-3456',
        'ABCD-EF12-3456-7890-ABCD',
        'ABCDEF1234567890',
        'ABCD-EF12-3456-789G',
    ])('[S-AUTH-5] %s — не код восстановления ни в одном формате', async (code) => {
        const encryptedSecret = totpService.encrypt('X');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });

        await expect(totpService.verifyCode(14, code)).resolves.toEqual({ valid: false, reason: 'malformed_code' });
    });

    test('returns { valid: false } for bogus code', async () => {
        const encryptedSecret = totpService.encrypt('X');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: false });

        // [A-11] «Неверный код» — это верный ФОРМАТ с неверным значением.
        // Проверки на мусорный формат живут в totpService.realOtplib.test.js.
        const result = await totpService.verifyCode(13, sixDigits());
        expect(result).toEqual({ valid: false });
    });

    test('throws "User not found" when row missing', async () => {
        db.query.mockResolvedValue({ rows: [] });
        await expect(totpService.verifyCode(999, '111111')).rejects.toThrow('User not found');
    });

    test('throws "2FA is not enabled" when user has no secret', async () => {
        db.query.mockResolvedValue({ rows: [{ totp_enabled: false, totp_secret: null }] });
        // Клиентская ошибка (вход админа без 2FA шлёт verify-2fa), а не 500.
        await expect(totpService.verifyCode(14, '111111'))
            .rejects.toMatchObject({ message: expect.stringContaining('2FA is not enabled'), statusCode: 400 });
    });
});

describe('totpService — anti-replay TTL (SEC-26)', () => {
    let realVerify;
    beforeEach(() => {
        jest.clearAllMocks();
        realVerify = otplib.verifySync;
    });
    afterEach(() => { otplib.verifySync = realVerify; });

    test('replay still blocked after a 61s sweep (TTL ≥ 120s)', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        const code = sixDigits();   // [A-11] формат обязателен
        const t0 = Date.now();
        const first = await totpService.verifyCode(8200, code);
        expect(first).toEqual({ valid: true, method: 'totp' });

        // The cleanup sweep fires ~61s later — still inside the 120s window,
        // so the code must remain blocked. With the old 60s TTL it would be
        // evicted here and the replay would wrongly succeed.
        totpService.sweepExpiredCodes(t0 + 61000);

        const second = await totpService.verifyCode(8200, code);
        expect(second).toEqual({ valid: false, reason: 'code_already_used' });
    });

    test('entry is evicted after the full window (~121s)', async () => {
        const encryptedSecret = totpService.encrypt('JBSWY3DPEHPK3PXP');
        db.query.mockResolvedValue({
            rows: [{ totp_secret: encryptedSecret, totp_enabled: true, recovery_codes: [] }],
        });
        otplib.verifySync = jest.fn().mockReturnValue({ valid: true });

        const code = sixDigits();   // [A-11] формат обязателен
        const t0 = Date.now();
        await totpService.verifyCode(8201, code);

        totpService.sweepExpiredCodes(t0 + 121000); // past the 120s window

        const afterEviction = await totpService.verifyCode(8201, code);
        expect(afterEviction).toEqual({ valid: true, method: 'totp' });
    });
});

describe('totpService — disable', () => {
    beforeEach(() => jest.clearAllMocks());

    test('non-admin can disable 2FA and cache is invalidated', async () => {
        db.query
            .mockResolvedValueOnce({ rows: [{ role: 'user' }] })
            .mockResolvedValueOnce({ rows: [] });

        await expect(totpService.disable(50)).resolves.toBe(true);

        const clearCall = db.query.mock.calls[1];
        expect(clearCall[0]).toMatch(/UPDATE users SET totp_enabled = false/);
        expect(cacheService.invalidate).toHaveBeenCalledWith('auth:user:50');
    });

    test('admin cannot disable 2FA via API', async () => {
        db.query.mockResolvedValue({ rows: [{ role: 'admin' }] });

        await expect(totpService.disable(1)).rejects.toThrow('Admins cannot disable 2FA');
    });

    test('throws "User not found" when row missing', async () => {
        db.query.mockResolvedValue({ rows: [] });
        await expect(totpService.disable(9999)).rejects.toThrow('User not found');
    });
});
