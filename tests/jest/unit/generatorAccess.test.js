'use strict';

/**
 * [S-PERIM-13] Генератор тестовых данных: CORS только по списку из env и
 * bearer-токен на изменяющих эндпоинтах. Раньше `app.use(cors())` отражал
 * любой Origin, а входа не было вовсе — любая страница в браузере оператора
 * могла переписать диапазоны или запустить генерацию.
 */

const express = require('express');
const cors = require('cors');
const request = require('supertest');

const { parseOrigins, requireToken, resolveApiToken } = require('../../../generator/src/access.cjs');

function makeApp({ origins = [], token = '' } = {}) {
    const app = express();
    if (origins.length) app.use(cors({ origin: origins }));
    app.get('/api/ranges', (_req, res) => res.json({ ok: true }));
    app.post('/api/ranges/1', requireToken(token), (_req, res) => res.json({ ok: true }));
    return app;
}

describe('[S-PERIM-13] доступ к генератору', () => {
    test('parseOrigins: пусто по умолчанию, запятые и пробелы', () => {
        expect(parseOrigins(undefined)).toEqual([]);
        expect(parseOrigins(' ')).toEqual([]);
        expect(parseOrigins('http://a.test, http://b.test ,,')).toEqual(['http://a.test', 'http://b.test']);
    });

    test('без списка CORS-заголовков нет', async () => {
        const res = await request(makeApp()).get('/api/ranges').set('Origin', 'https://evil.test');
        expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    test('со списком отражается только разрешённый Origin', async () => {
        const app = makeApp({ origins: ['http://localhost:8081'] });
        const ok = await request(app).get('/api/ranges').set('Origin', 'http://localhost:8081');
        expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:8081');
        const bad = await request(app).get('/api/ranges').set('Origin', 'https://evil.test');
        expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    });

    test('с токеном изменяющий запрос без/с неверным/с верным Bearer', async () => {
        const app = makeApp({ token: 's3cret-token' });
        expect((await request(app).post('/api/ranges/1')).status).toBe(401);
        expect((await request(app).post('/api/ranges/1').set('Authorization', 'Bearer nope')).status).toBe(401);
        expect((await request(app).post('/api/ranges/1').set('Authorization', 's3cret-token')).status).toBe(401);
        expect((await request(app).post('/api/ranges/1').set('Authorization', 'Bearer s3cret-token')).status).toBe(200);
        // чтение токена не требует
        expect((await request(app).get('/api/ranges')).status).toBe(200);
    });

    test('без токена (только при GENERATOR_ALLOW_NO_AUTH) изменяющий запрос проходит', async () => {
        expect((await request(makeApp()).post('/api/ranges/1')).status).toBe(200);
    });

    test('resolveApiToken: токен обязателен всегда, не только в production', () => {
        for (const NODE_ENV of ['production', 'development', undefined]) {
            expect(() => resolveApiToken({ NODE_ENV })).toThrow(/GENERATOR_API_TOKEN/);
            expect(() => resolveApiToken({ NODE_ENV, GENERATOR_API_TOKEN: '  ' })).toThrow(/GENERATOR_API_TOKEN/);
            expect(() => resolveApiToken({ NODE_ENV, GENERATOR_API_TOKEN: 'CHANGE_ME' })).toThrow(/GENERATOR_API_TOKEN/);
            expect(resolveApiToken({ NODE_ENV, GENERATOR_API_TOKEN: ' tok ' })).toBe('tok');
        }
    });

    test('resolveApiToken: явный GENERATOR_ALLOW_NO_AUTH=true снимает требование, токен при этом главнее', () => {
        expect(resolveApiToken({ GENERATOR_ALLOW_NO_AUTH: 'true' })).toBe('');
        expect(resolveApiToken({ GENERATOR_ALLOW_NO_AUTH: 'true', GENERATOR_API_TOKEN: 'CHANGE_ME' })).toBe('');
        expect(resolveApiToken({ GENERATOR_ALLOW_NO_AUTH: 'true', GENERATOR_API_TOKEN: 'tok' })).toBe('tok');
        // только буквальное true
        expect(() => resolveApiToken({ GENERATOR_ALLOW_NO_AUTH: '1' })).toThrow(/GENERATOR_API_TOKEN/);
    });
});
