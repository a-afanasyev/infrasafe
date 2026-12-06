'use strict';

// [S-AUTH-9] Весь /integration/* — только для admin, с настоящим isAdmin.
// Раньше request-counts и building-requests стояли выше router.use(isAdmin)
// и читались любой ролью.

jest.mock('../../../src/config/database', () => ({
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 })
}));
jest.mock('../../../src/services/ukIntegrationService', () => ({
    getRequestCounts: jest.fn().mockResolvedValue({}),
    getBuildingRequests: jest.fn().mockResolvedValue([]),
    getConfig: jest.fn().mockResolvedValue({})
}));

const express = require('express');
const request = require('supertest');

const UUID = '11111111-1111-4111-8111-111111111111';
const PATHS = ['/request-counts', `/building-requests/${UUID}`, '/config'];

function buildApp(role) {
    const app = express();
    app.use((req, _res, next) => { req.user = { user_id: 1, username: 'u', role }; next(); });
    app.use('/integration', require('../../../src/routes/integrationRoutes'));
    app.use(require('../../../src/middleware/errorHandler'));
    return app;
}

describe('[S-AUTH-9] /integration/* is admin-only', () => {
    test.each(PATHS)('role=user GET %s → 403', async (path) => {
        const res = await request(buildApp('user')).get(`/integration${path}`);
        expect(res.status).toBe(403);
    });

    test.each(PATHS)('role=admin GET %s → 200', async (path) => {
        const res = await request(buildApp('admin')).get(`/integration${path}`);
        expect(res.status).toBe(200);
    });
});
