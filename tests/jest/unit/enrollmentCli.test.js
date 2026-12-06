'use strict';

// [S-AUTH-6] CLI выдачи ключа подключения 2FA: reset-2fa выдаёт его сразу после
// сброса, issue-2fa-enrollment — по запросу. SQL и срок — в
// tests/jest/db/totpEnrollmentToken.db.test.js; здесь только проводка.

jest.mock('../../../src/config/database', () => ({ init: jest.fn(), close: jest.fn() }));
jest.mock('../../../src/models/User', () => ({ resetTotpByUsername: jest.fn(), findByLogin: jest.fn() }));
jest.mock('../../../src/services/totpService', () => ({ issueEnrollmentToken: jest.fn() }));
jest.mock('../../../src/services/authService', () => ({ clearEnrollmentLocks: jest.fn() }));

const db = require('../../../src/config/database');
const User = require('../../../src/models/User');
const totpService = require('../../../src/services/totpService');
const authService = require('../../../src/services/authService');
const { resetTwoFactor } = require('../../../src/cli/reset-2fa');
const { issueEnrollment, formatEnrollment } = require('../../../src/cli/issue-2fa-enrollment');

const ISSUED = { token: 'ab'.repeat(16), user: { user_id: 3, username: 'owner', was_locked_until: null }, expiresAt: new Date('2026-12-07T10:00:00Z') };

beforeEach(() => jest.clearAllMocks());

test('reset-2fa: после сброса выдаёт ключ подключения', async () => {
    User.resetTotpByUsername.mockResolvedValue({ user_id: 3, username: 'owner', role: 'admin' });
    totpService.issueEnrollmentToken.mockResolvedValue(ISSUED);

    const result = await resetTwoFactor('owner');

    expect(totpService.issueEnrollmentToken).toHaveBeenCalledWith('owner');
    expect(authService.clearEnrollmentLocks).toHaveBeenCalledWith(3);
    expect(result).toMatchObject({ status: 'reset', enrollment: ISSUED });
    expect(db.close).toHaveBeenCalled();
});

test('reset-2fa: логина нет — ключ не выдаётся', async () => {
    User.resetTotpByUsername.mockResolvedValue(null);
    await expect(resetTwoFactor('ghost')).resolves.toEqual({ status: 'not-found' });
    expect(totpService.issueEnrollmentToken).not.toHaveBeenCalled();
});

test('reset-2fa: сбой выдачи ключа — сброс всё равно сообщается, с причиной', async () => {
    User.resetTotpByUsername.mockResolvedValue({ user_id: 3, username: 'owner', role: 'admin' });
    totpService.issueEnrollmentToken.mockRejectedValue(new Error('db hiccup'));
    await expect(resetTwoFactor('owner')).resolves.toMatchObject({
        status: 'reset', enrollment: null, enrollmentError: 'db hiccup'
    });
});

test('issue-2fa-enrollment: выдаёт ключ, снимает блокировки и закрывает пул', async () => {
    totpService.issueEnrollmentToken.mockResolvedValue(ISSUED);
    authService.clearEnrollmentLocks.mockResolvedValue({ twoFaCounter: 1, enrollmentSources: 2 });
    const { issued } = await issueEnrollment('owner');
    expect(issued).toBe(ISSUED);
    expect(issued.cleared).toEqual({ twoFaCounter: 1, enrollmentSources: 2 });
    expect(authService.clearEnrollmentLocks).toHaveBeenCalledWith(3);
    expect(db.close).toHaveBeenCalled();
});

test.each([
    [null, 'not-found'],
    [{ username: 'owner', totp_enabled: true }, '2fa-enabled'],
    [{ username: 'owner', totp_enabled: false }, 'not-found'],
    // найден по e-mail — выдача ищет по логину, значит «не найден»
    [{ username: 'other', totp_enabled: true }, 'not-found'],
])('issue-2fa-enrollment: не выдан → причина (%j → %s)', async (row, reason) => {
    totpService.issueEnrollmentToken.mockResolvedValue(null);
    User.findByLogin.mockResolvedValue(row);
    await expect(issueEnrollment('owner')).resolves.toEqual({ issued: null, reason });
});

test('текст оператору: снятые счётчики 2FA и ключа', () => {
    const text = formatEnrollment({ ...ISSUED, cleared: { twoFaCounter: 1, enrollmentSources: 3 } });
    expect(text).toContain('Счётчик промахов 2FA учётной записи снят');
    expect(text).toContain('с источников: 3');
    const clean = formatEnrollment({ ...ISSUED, cleared: { twoFaCounter: 0, enrollmentSources: 0 } });
    expect(clean).toContain('Промахов 2FA на учётной записи не было');
    expect(clean).toContain('ни с одного источника не было');
});

test('текст оператору содержит ключ, срок и состояние блокировки', () => {
    const text = formatEnrollment(ISSUED);
    expect(text).toContain(ISSUED.token);
    expect(text).toContain('2026-12-07T10:00:00.000Z');
    expect(text).toContain('не была заблокирована');
    const locked = formatEnrollment({ ...ISSUED, user: { ...ISSUED.user, was_locked_until: new Date('2026-12-06T12:00:00Z') } });
    expect(locked).toContain('Блокировка входа снята (действовала до 2026-12-06T12:00:00.000Z)');
});
