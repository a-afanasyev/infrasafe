'use strict';

// [S-AUTH-6] CLI выдачи ключа подключения 2FA: reset-2fa выдаёт его сразу после
// сброса, issue-2fa-enrollment — по запросу. SQL и срок — в
// tests/jest/db/totpEnrollmentToken.db.test.js; здесь только проводка.

jest.mock('../../../src/config/database', () => ({ init: jest.fn(), close: jest.fn() }));
jest.mock('../../../src/models/User', () => ({ resetTotpByUsername: jest.fn() }));
jest.mock('../../../src/services/totpService', () => ({ issueEnrollmentToken: jest.fn() }));

const db = require('../../../src/config/database');
const User = require('../../../src/models/User');
const totpService = require('../../../src/services/totpService');
const { resetTwoFactor } = require('../../../src/cli/reset-2fa');
const { issueEnrollment, formatEnrollment } = require('../../../src/cli/issue-2fa-enrollment');

const ISSUED = { token: 'ab'.repeat(16), user: { user_id: 3, username: 'owner' }, expiresAt: new Date('2026-12-07T10:00:00Z') };

beforeEach(() => jest.clearAllMocks());

test('reset-2fa: после сброса выдаёт ключ подключения', async () => {
    User.resetTotpByUsername.mockResolvedValue({ user_id: 3, username: 'owner', role: 'admin' });
    totpService.issueEnrollmentToken.mockResolvedValue(ISSUED);

    const result = await resetTwoFactor('owner');

    expect(totpService.issueEnrollmentToken).toHaveBeenCalledWith('owner');
    expect(result).toMatchObject({ status: 'reset', enrollment: ISSUED });
    expect(db.close).toHaveBeenCalled();
});

test('reset-2fa: логина нет — ключ не выдаётся', async () => {
    User.resetTotpByUsername.mockResolvedValue(null);
    await expect(resetTwoFactor('ghost')).resolves.toEqual({ status: 'not-found' });
    expect(totpService.issueEnrollmentToken).not.toHaveBeenCalled();
});

test('issue-2fa-enrollment: выдаёт ключ и закрывает пул', async () => {
    totpService.issueEnrollmentToken.mockResolvedValue(ISSUED);
    await expect(issueEnrollment('owner')).resolves.toBe(ISSUED);
    expect(db.close).toHaveBeenCalled();
});

test('текст оператору содержит ключ и срок', () => {
    const text = formatEnrollment(ISSUED);
    expect(text).toContain(ISSUED.token);
    expect(text).toContain('2026-12-07T10:00:00.000Z');
});
