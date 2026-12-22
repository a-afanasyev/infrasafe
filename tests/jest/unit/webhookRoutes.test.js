'use strict';

jest.mock('../../../src/services/ukIntegrationService', () => ({
    isEnabled: jest.fn(),
    verifyWebhookSignature: jest.fn(),
    isDuplicateEvent: jest.fn(),
    logEvent: jest.fn(),
    handleBuildingWebhook: jest.fn()
}));
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
}));
jest.mock('../../../src/utils/webhookValidation', () => ({
    isValidUUID: jest.fn(),
    // [L-6] Домен события здания проверяется теперь на входе. Частичный мок
    // модуля — мина для каждого следующего импорта: отсутствующая функция даёт
    // не «не проверили», а TypeError и 500 на ровном месте.
    isValidBuildingEvent: jest.fn(),
    isValidRequestEvent: jest.fn()
}));
const { isValidUUID, isValidBuildingEvent, isValidRequestEvent } = require('../../../src/utils/webhookValidation');

const ukIntegrationService = require('../../../src/services/ukIntegrationService');
const webhookRoutes = require('../../../src/routes/webhookRoutes');
const verifyWebhook = webhookRoutes.verifyWebhook;

function createMockReqRes(body = {}, headers = {}) {
    const req = {
        body,
        headers,
        rawBody: JSON.stringify(body),
        get: jest.fn((name) => headers[name.toLowerCase()])
    };
    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis()
    };
    const next = jest.fn();
    return { req, res, next };
}

describe('webhookRoutes', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterAll(() => {
        if (webhookRoutes.webhookLimiter) {
            webhookRoutes.webhookLimiter.destroy();
        }
    });

    describe('verifyWebhook middleware', () => {
        it('returns 503 when UK integration is disabled', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(false);
            const { req, res, next } = createMockReqRes();

            await verifyWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.json).toHaveBeenCalledWith({
                success: false,
                message: 'UK integration is disabled'
            });
            expect(next).not.toHaveBeenCalled();
        });

        it('returns 401 when x-webhook-signature header is missing', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            const { req, res, next } = createMockReqRes({}, {});

            await verifyWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ success: false })
            );
            expect(next).not.toHaveBeenCalled();
        });

        it('returns 401 when signature is invalid', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(false);
            const { req, res, next } = createMockReqRes(
                { event: 'test' },
                { 'x-webhook-signature': 't=12345,v1=invalidsig' }
            );

            await verifyWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ success: false })
            );
            expect(next).not.toHaveBeenCalled();
        });

        it('calls next() when signature is valid', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            const { req, res, next } = createMockReqRes(
                { event: 'test' },
                { 'x-webhook-signature': 't=12345,v1=validsig' }
            );

            await verifyWebhook(req, res, next);

            expect(next).toHaveBeenCalledTimes(1);
            expect(res.status).not.toHaveBeenCalled();
        });

        // УК считает 400/401/403 окончательным отказом и не повторяет; сбой
        // хранилища защиты от повторов — временный, поэтому 503 + Retry-After.
        it('returns 503 with Retry-After when the replay store is unavailable', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockRejectedValue(
                Object.assign(new Error('webhook replay store unavailable'), { code: 'REPLAY_STORE_UNAVAILABLE' })
            );
            const { req, res, next } = createMockReqRes(
                { event: 'test' },
                { 'x-webhook-signature': 't=12345,v1=validsig' }
            );
            res.set = jest.fn().mockReturnThis();

            await verifyWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(503);
            expect(res.set).toHaveBeenCalledWith('Retry-After', expect.any(String));
            expect(next).not.toHaveBeenCalled();
        });

        it('returns 500 when an unexpected error is thrown', async () => {
            ukIntegrationService.isEnabled.mockRejectedValue(new Error('Unexpected DB error'));
            const { req, res, next } = createMockReqRes();

            await verifyWebhook(req, res, next);

            expect(res.status).toHaveBeenCalledWith(500);
            expect(res.json).toHaveBeenCalledWith(
                expect.objectContaining({ success: false })
            );
            expect(next).not.toHaveBeenCalled();
        });
    });

    const request = require('supertest');
    const express = require('express');

    describe('POST /building — building sync', () => {
        let app;

        beforeEach(() => {
            app = express();
            app.use(express.json({
                verify: (req, res, buf) => { req.rawBody = buf.toString(); }
            }));
            app.use('/', webhookRoutes);
            isValidUUID.mockReturnValue(true); // default: valid UUID
            isValidBuildingEvent.mockReturnValue(true);
            isValidRequestEvent.mockReturnValue(true);
        });

        it('calls handleBuildingWebhook for building events', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            ukIntegrationService.isDuplicateEvent.mockResolvedValue(false);
            ukIntegrationService.handleBuildingWebhook.mockResolvedValue();

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                event: 'building.created',
                building: { id: 15, name: 'Дом 42', address: 'ул. Навои, 42', town: 'Ташкент' }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(ukIntegrationService.handleBuildingWebhook).toHaveBeenCalledWith(
                expect.objectContaining({ event: 'building.created' })
            );
        });

        it('returns 500 when handleBuildingWebhook throws', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            ukIntegrationService.isDuplicateEvent.mockResolvedValue(false);
            ukIntegrationService.handleBuildingWebhook.mockRejectedValue(new Error('DB error'));

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                event: 'building.created',
                building: { id: 15, name: 'Дом 42', address: 'ул. Навои, 42', town: 'Ташкент' }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(500);
            expect(res.body.success).toBe(false);
        });

        it('[U-03] событие ещё обрабатывается → 503 и Retry-After', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            ukIntegrationService.isDuplicateEvent.mockResolvedValue(false);
            ukIntegrationService.handleBuildingWebhook.mockRejectedValue(
                Object.assign(new Error('busy'), { code: 'EVENT_IN_PROGRESS' })
            );

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send({
                    event_id: '550e8400-e29b-41d4-a716-446655440000',
                    event: 'building.created',
                    building: { id: 15, name: 'Дом 42', address: 'ул. Навои, 42', town: 'Ташкент' }
                });

            expect(res.status).toBe(503);
            expect(res.headers['retry-after']).toBe('60');
        });

        it('returns 200 for duplicate event_id', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            ukIntegrationService.isDuplicateEvent.mockResolvedValue(true);

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                event: 'building.created',
                building: { id: 15, name: 'Дом 42', address: 'ул. Навои, 42', town: 'Ташкент' }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(200);
            expect(res.body.message).toBe('Already processed');
            expect(ukIntegrationService.handleBuildingWebhook).not.toHaveBeenCalled();
        });

        it('rejects missing event_id with 400', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            isValidUUID.mockReturnValue(false);

            const body = {
                event: 'building.created',
                building: { id: 15 }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Invalid or missing event_id');
        });

        it('rejects missing event field with 400', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                building: { id: 15 }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Missing required field: event');
        });

        it('rejects missing building field with 400', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                event: 'building.created'
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Missing required field: building');
        });

        it('rejects non-integer building.id with 400', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);

            const body = {
                event_id: '550e8400-e29b-41d4-a716-446655440000',
                event: 'building.created',
                building: { id: 'abc', name: 'Test' }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.message).toContain('Invalid building.id');
        });

        it('rejects non-UUID event_id with 400', async () => {
            ukIntegrationService.isEnabled.mockResolvedValue(true);
            ukIntegrationService.verifyWebhookSignature.mockResolvedValue(true);
            isValidUUID.mockReturnValue(false);

            const body = {
                event_id: 'not-a-valid-uuid',
                event: 'building.created',
                building: { id: 15 }
            };

            const res = await request(app)
                .post('/building')
                .set('x-webhook-signature', 't=1234567890,v1=abc123')
                .send(body);

            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Invalid or missing event_id');
            expect(ukIntegrationService.isDuplicateEvent).not.toHaveBeenCalled();
        });
    });

    describe('module export', () => {
        it('exports an Express router (typeof === function)', () => {
            expect(typeof webhookRoutes).toBe('function');
        });

        it('exports verifyWebhook as a named property', () => {
            expect(typeof webhookRoutes.verifyWebhook).toBe('function');
        });
    });
});
