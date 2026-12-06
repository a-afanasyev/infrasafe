/**
 * [S-AUTH-8] Публичный GET /map-layer-counts шёл без лимитера приложения:
 * аноним гонял восемь count(*) на запрос сколько угодно. Теперь на маршруте
 * тот же лимитер данных карты, что на /buildings-metrics (60/мин на IP).
 */
jest.mock('../../../src/models/MapLayerCounts', () => ({
    getCounts: jest.fn().mockResolvedValue({ buildings: 1 })
}));
jest.mock('../../../src/services/cacheService', () => ({
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined)
}));

const express = require('express');
const request = require('supertest');
const { applyMapDataRateLimit, destroyAllLimiters } = require('../../../src/middleware/rateLimiter');
const router = require('../../../src/routes/mapLayerCountsRoutes');

afterAll(() => destroyAllLimiters());

test('маршрут проходит через лимитер данных карты', () => {
    const handles = router.stack[0].route.stack.map((layer) => layer.handle);
    expect(handles).toEqual(expect.arrayContaining(applyMapDataRateLimit));
});

test('61-й запрос за минуту с одного адреса получает 429', async () => {
    const app = express();
    app.use('/map-layer-counts', router);

    for (let i = 0; i < 60; i++) {
        const ok = await request(app).get('/map-layer-counts');
        expect(ok.status).toBe(200);
    }
    const res = await request(app).get('/map-layer-counts');
    expect(res.status).toBe(429);
});
