'use strict';

// [S-AUTH-11a] Лимит 16 КБ у /api/csp-report действует в собранном приложении.
// Глобальный express.json(1mb) в server.js стоял раньше и разбирал тело сам,
// так что локальный парсер роутера видел уже разобранное тело и лимита не
// применял: отчёт на 100 КБ получал 204.

const request = require('supertest');

jest.mock('../../../src/config/database', () => ({
    init: jest.fn().mockResolvedValue(true),
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    close: jest.fn().mockResolvedValue(undefined),
    getPool: jest.fn()
}));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn()
}));

let app;
beforeAll(() => { app = require('../../../src/server'); });

const report = (padBytes) => JSON.stringify({
    'csp-report': { 'violated-directive': 'script-src', 'blocked-uri': 'inline', pad: 'x'.repeat(padBytes) }
});

describe('[S-AUTH-11a] /api/csp-report body limit', () => {
    test.each(['application/json', 'application/csp-report', 'application/reports+json'])(
        '100 KB %s → 413', async (type) => {
            const res = await request(app).post('/api/csp-report').set('Content-Type', type).send(report(100 * 1024));
            expect(res.status).toBe(413);
        });

    test('case/trailing-slash variants of the path are limited too', async () => {
        const res = await request(app).post('/API/csp-report/').set('Content-Type', 'application/json').send(report(100 * 1024));
        expect(res.status).toBe(413);
    });

    test('a normal report is still accepted (204)', async () => {
        const res = await request(app).post('/api/csp-report').set('Content-Type', 'application/json').send(report(100));
        expect(res.status).toBe(204);
    });

    test('other routes keep the 1 MB global JSON parser', async () => {
        const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json')
            .send(JSON.stringify({ username: 'u', password: 'p', pad: 'x'.repeat(100 * 1024) }));
        expect(res.status).not.toBe(413);
    });
});
