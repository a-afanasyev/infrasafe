'use strict';

/**
 * Tests for UKIntegrationService Phase 3-5 additions:
 * resolveBuildingIds, sendAlertToUK, handleRequestWebhook,
 * getRequestCounts, getBuildingRequests, invalidateRequestCache.
 */

// [A-03] Намерение и очередь теперь пишутся ОДНОЙ транзакцией, поэтому у
// двойника БД должен быть withTransaction, исполняющий колбэк. Двойник клиента —
// тот же объект: в этих сьютах модели замоканы, и SQL никуда не уходит.
jest.mock('../../../src/config/database', () => {
    const client = { query: jest.fn() };
    return {
        query: jest.fn(),
        withTransaction: jest.fn(async (fn) => fn(client)),
    };
});
jest.mock('../../../src/utils/logger', () => ({
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn()
}));
jest.mock('../../../src/models/IntegrationConfig', () => ({
    isEnabled: jest.fn(),
    getAll: jest.fn(),
    set: jest.fn()
}));
jest.mock('../../../src/models/IntegrationLog', () => ({
    create: jest.fn(),
    findByEventId: jest.fn(),
    updateStatus: jest.fn(),
    reclaimByEventId: jest.fn(),
    findRecentFromUK: jest.fn(async () => []),
    hasOtherPendingFromUK: jest.fn(async () => false)
}));
jest.mock('../../../src/models/Building', () => ({
    findByExternalId: jest.fn(),
    createFromUK: jest.fn(),
    updateFromUK: jest.fn(),
    softDelete: jest.fn()
}));
jest.mock('../../../src/models/AlertRule', () => ({
    findByTypeAndSeverity: jest.fn()
}));
jest.mock('../../../src/models/AlertRequestMap', () => ({
    findByAlertAndBuilding: jest.fn(),
    create: jest.fn(),
    markSent: jest.fn(),
    findByRequestNumber: jest.fn(),
    findByIdempotencyKey: jest.fn(),
    updateStatus: jest.fn(),
    areAllTerminal: jest.fn()
}));
// [Sprint 9 / FIX-007] ukApiClient is gone. Outbound now goes through
// UkOutbox.enqueue (drain worker handles the actual UK POST in
// ukOutboxService); counters now query alert_request_map via db.query.
jest.mock('../../../src/models/UkOutbox', () => ({
    enqueue: jest.fn()
}));
jest.mock('../../../src/models/UkRequest', () => ({
    reconcile: jest.fn(),
    updateStatus: jest.fn()
}));
jest.mock('../../../src/services/alertService', () => ({
    resolveAlert: jest.fn()
}));
jest.mock('../../../src/utils/webhookValidation', () => ({
    isValidBuildingEvent: jest.fn()
}));

const db = require('../../../src/config/database');
const IntegrationConfig = require('../../../src/models/IntegrationConfig');
const IntegrationLog = require('../../../src/models/IntegrationLog');
const AlertRule = require('../../../src/models/AlertRule');
const AlertRequestMap = require('../../../src/models/AlertRequestMap');
const UkOutbox = require('../../../src/models/UkOutbox');
const UkRequest = require('../../../src/models/UkRequest');
const logger = require('../../../src/utils/logger');
const service = require('../../../src/services/ukIntegrationService');

describe('UKIntegrationService — Phase 3-5', () => {
    const ORIGINAL_ENV = { ...process.env };

    beforeEach(() => {
        jest.clearAllMocks();
        service.invalidateRequestCache();
        process.env = { ...ORIGINAL_ENV };
        // Sprint 9 / FIX-007: most sendAlertToUK tests assume the webhook
        // sender is enabled. Tests for the dormant path explicitly clear
        // this in their own setup.
        process.env.UK_USE_WEBHOOK_SENDER = 'true';
    });

    afterAll(() => {
        process.env = ORIGINAL_ENV;
    });

    // -------------------------------------------------------------------------
    // resolveBuildingIds
    // -------------------------------------------------------------------------
    describe('resolveBuildingIds()', () => {
        it('returns buildings for transformer infrastructure type', async () => {
            const mockRows = [
                { building_id: 1, external_id: 'ext-1' },
                { building_id: 2, external_id: 'ext-2' }
            ];
            db.query.mockResolvedValue({ rows: mockRows });

            const result = await service.resolveBuildingIds(10, 'transformer');

            expect(result).toEqual(mockRows);
            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('primary_transformer_id'),
                [10]
            );
        });

        it('returns buildings for controller infrastructure type', async () => {
            db.query.mockResolvedValue({ rows: [{ building_id: 5, external_id: 'ext-5' }] });

            const result = await service.resolveBuildingIds(3, 'controller');

            expect(result).toHaveLength(1);
            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('controller_id'),
                [3]
            );
        });

        it('returns buildings for water_source infrastructure type', async () => {
            db.query.mockResolvedValue({ rows: [{ building_id: 7, external_id: 'ext-7' }] });

            const result = await service.resolveBuildingIds(4, 'water_source');

            expect(result).toHaveLength(1);
            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('cold_water_source_id'),
                [4]
            );
        });

        it('returns buildings for heat_source infrastructure type', async () => {
            db.query.mockResolvedValue({ rows: [{ building_id: 8, external_id: 'ext-8' }] });

            const result = await service.resolveBuildingIds(6, 'heat_source');

            expect(result).toHaveLength(1);
            expect(db.query).toHaveBeenCalledWith(
                expect.stringContaining('heat_source_id'),
                [6]
            );
        });

        it('returns empty array and logs warning for unknown infrastructure type', async () => {
            const result = await service.resolveBuildingIds(1, 'unknown_type');

            expect(result).toEqual([]);
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining("unknown infrastructure_type 'unknown_type'")
            );
            expect(db.query).not.toHaveBeenCalled();
        });

        it('returns empty array on database error', async () => {
            db.query.mockRejectedValue(new Error('DB connection lost'));

            const result = await service.resolveBuildingIds(10, 'transformer');

            expect(result).toEqual([]);
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('resolveBuildingIds error')
            );
        });
    });

    // -------------------------------------------------------------------------
    // sendAlertToUK
    // -------------------------------------------------------------------------
    describe('sendAlertToUK()', () => {
        const alertData = {
            alert_id: 100,
            type: 'voltage_drop',
            severity: 'critical',
            infrastructure_id: 10,
            infrastructure_type: 'transformer',
            message: 'Voltage dropped below threshold'
        };

        it('does nothing when integration is disabled', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(false);

            await service.sendAlertToUK(alertData);

            expect(AlertRule.findByTypeAndSeverity).not.toHaveBeenCalled();
        });

        it('does nothing when no matching alert rule found', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue(null);

            await service.sendAlertToUK(alertData);

            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('no matching rule')
            );
        });

        it('does nothing when no buildings resolved', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({ rows: [] });

            await service.sendAlertToUK(alertData);

            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('no buildings found')
            );
        });

        it('skips buildings without external_id', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: null }]
            });

            await service.sendAlertToUK(alertData);

            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('has no external_id')
            );
            expect(UkOutbox.enqueue).not.toHaveBeenCalled();
        });

        it('skips buildings already sent (existing mapping with sent status)', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            AlertRequestMap.findByAlertAndBuilding.mockResolvedValue({
                id: 50,
                status: 'sent',
                idempotency_key: 'key-1'
            });

            await service.sendAlertToUK(alertData);

            expect(UkOutbox.enqueue).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('already sent')
            );
        });

        it('retries pending mapping by enqueueing with existing idempotency_key', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            AlertRequestMap.findByAlertAndBuilding.mockResolvedValue({
                id: 50,
                status: 'pending',
                idempotency_key: 'existing-key'
            });
            UkOutbox.enqueue.mockResolvedValue({ id: 1, event_id: 'existing-key' });
            IntegrationLog.create.mockResolvedValue({ id: 1 });

            await service.sendAlertToUK(alertData);

            expect(AlertRequestMap.create).not.toHaveBeenCalled();
            // Sprint 9: drain worker (not alertForwarder) will call
            // AlertRequestMap.markSent after UK responds — assert NOT here.
            expect(AlertRequestMap.markSent).not.toHaveBeenCalled();
            expect(UkOutbox.enqueue).toHaveBeenCalledWith(
                expect.objectContaining({
                    event_id: 'existing-key',
                    payload_body: expect.any(String)
                })
            );
            const enqueueCall = UkOutbox.enqueue.mock.calls[0][0];
            const parsed = JSON.parse(enqueueCall.payload_body);
            expect(parsed.event_id).toBe('existing-key');
            expect(parsed.event).toBe('alert.created');
            expect(parsed.alert.external_id).toBe('ext-1');
        });

        it('creates new mapping and enqueues outbox event for new alert', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            AlertRequestMap.findByAlertAndBuilding.mockResolvedValue(null);
            AlertRequestMap.create.mockResolvedValue({
                id: 60,
                idempotency_key: 'new-key'
            });
            UkOutbox.enqueue.mockResolvedValue({ id: 2, event_id: 'new-key' });
            IntegrationLog.create.mockResolvedValue({ id: 2 });

            await service.sendAlertToUK(alertData);

            // [A-03] Второй аргумент — клиент ТРАНЗАКЦИИ, и это не деталь
            // вызова: намерение и очередь обязаны писаться атомарно, иначе
            // падение между ними оставляет активный алерт без заявки в УК
            // навсегда (дедуп душит повтор, drain отсутствующую строку не
            // восстанавливает). Проверяем и то, что очередь пишется ТЕМ ЖЕ
            // клиентом.
            expect(AlertRequestMap.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    infrasafe_alert_id: 100,
                    building_external_id: 'ext-1',
                    status: 'pending'
                }),
                expect.objectContaining({ query: expect.any(Function) })
            );
            expect(db.withTransaction).toHaveBeenCalledTimes(1);
            const armClient = AlertRequestMap.create.mock.calls[0][1];
            const outboxClient = UkOutbox.enqueue.mock.calls[0][1];
            expect(outboxClient).toBe(armClient);
            // Sprint 9: payload carries the full Phase 2 alert envelope.
            // category/urgency are NOT in payload — UK derives them from
            // type+severity per O3.
            const enqueueCall = UkOutbox.enqueue.mock.calls[0][0];
            const parsed = JSON.parse(enqueueCall.payload_body);
            expect(parsed.alert.external_id).toBe('ext-1');
            expect(parsed.alert.type).toBe('voltage_drop');
            expect(parsed.alert.severity).toBe('critical');
            expect(parsed.alert.message).toBe('Voltage dropped below threshold');
            // markSent moves to drain worker, not alertForwarder
            expect(AlertRequestMap.markSent).not.toHaveBeenCalled();
        });

        it('does not enqueue when UK_USE_WEBHOOK_SENDER is disabled (dormant)', async () => {
            // Sprint 9 / D5: prod default keeps the sender dormant.
            delete process.env.UK_USE_WEBHOOK_SENDER;
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            AlertRequestMap.findByAlertAndBuilding.mockResolvedValue(null);
            AlertRequestMap.create.mockResolvedValue({ id: 60, idempotency_key: 'k' });

            await service.sendAlertToUK(alertData);

            // Mapping is created (so flag-flip catches up) but no enqueue.
            expect(AlertRequestMap.create).toHaveBeenCalled();
            expect(UkOutbox.enqueue).not.toHaveBeenCalled();
        });

        it('handles race condition when create returns null (concurrent insert)', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            // First call returns null (no existing), second returns null on create
            AlertRequestMap.findByAlertAndBuilding
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: 70, status: 'sent', idempotency_key: 'race-key' });
            AlertRequestMap.create.mockResolvedValue(null);

            await service.sendAlertToUK(alertData);

            // Should skip because race winner has status 'sent'
            expect(UkOutbox.enqueue).not.toHaveBeenCalled();
        });

        it('handles race condition: create null, race winner pending', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [{ building_id: 1, external_id: 'ext-1' }]
            });
            AlertRequestMap.findByAlertAndBuilding
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({ id: 70, status: 'pending', idempotency_key: 'race-key' });
            AlertRequestMap.create.mockResolvedValue(null);
            UkOutbox.enqueue.mockResolvedValue({ id: 3, event_id: 'race-key' });
            IntegrationLog.create.mockResolvedValue({ id: 3 });

            await service.sendAlertToUK(alertData);

            expect(UkOutbox.enqueue).toHaveBeenCalledWith(
                expect.objectContaining({ event_id: 'race-key' })
            );
            // markSent moves to drain worker
            expect(AlertRequestMap.markSent).not.toHaveBeenCalled();
        });

        it('logs error per building but continues with others on per-building failure', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            AlertRule.findByTypeAndSeverity.mockResolvedValue({
                uk_category: 'electricity',
                uk_urgency: 'high'
            });
            db.query.mockResolvedValue({
                rows: [
                    { building_id: 1, external_id: 'ext-1' },
                    { building_id: 2, external_id: 'ext-2' }
                ]
            });
            AlertRequestMap.findByAlertAndBuilding.mockResolvedValue(null);
            AlertRequestMap.create
                .mockRejectedValueOnce(new Error('DB constraint error'))
                .mockResolvedValueOnce({ id: 80, idempotency_key: 'key-2' });
            UkOutbox.enqueue.mockResolvedValue({ id: 4, event_id: 'key-2' });
            IntegrationLog.create.mockResolvedValue({ id: 4 });

            await service.sendAlertToUK(alertData);

            // First building fails, second should succeed
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('failed for building 1')
            );
            expect(UkOutbox.enqueue).toHaveBeenCalledTimes(1);
        });

        it('does not throw on top-level error (graceful degradation)', async () => {
            IntegrationConfig.isEnabled.mockRejectedValue(new Error('Total failure'));

            await expect(service.sendAlertToUK(alertData)).resolves.toBeUndefined();

            // isEnabled catches its own error and returns false, so sendAlertToUK returns early.
            // The error is logged by isEnabled, not sendAlertToUK.
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('isEnabled error')
            );
        });

        // ---------------------------------------------------------------------
        // [UK contract] uk_urgency_override on the wire must be a canonical
        // key: low | medium | high | critical. The DB column alert_rules
        // .uk_urgency may still hold legacy Russian (Обычная/Средняя/Срочная/
        // Критическая) — the forwarder normalizes to keys at send time so the
        // outbound payload always speaks keys, regardless of stored value.
        // ---------------------------------------------------------------------
        describe('uk_urgency_override → canonical key', () => {
            const reopenAlert = {
                ...alertData,
                reopen_chain_id: 'chain-1',
                reopen_sequence: 2,
                previous_uk_request_number: '260524-003'
            };

            const setup = (rule) => {
                IntegrationConfig.isEnabled.mockResolvedValue(true);
                AlertRule.findByTypeAndSeverity.mockResolvedValue(rule);
                db.query.mockResolvedValue({ rows: [{ building_id: 1, external_id: 'ext-1' }] });
                AlertRequestMap.findByAlertAndBuilding.mockResolvedValue(null);
                AlertRequestMap.create.mockResolvedValue({ id: 60, idempotency_key: 'new-key' });
                UkOutbox.enqueue.mockResolvedValue({ id: 2, event_id: 'new-key' });
                IntegrationLog.create.mockResolvedValue({ id: 2 });
            };

            const overrideFromLastEnqueue = () => {
                const enqueueCall = UkOutbox.enqueue.mock.calls[0][0];
                return JSON.parse(enqueueCall.payload_body).alert.uk_urgency_override;
            };

            it('engineer_required → "critical" (not "Критическая")', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'Срочная' });

                // [AUD-001 PR-B Step 5b] engineer path now requires verificationId
                // (deterministic event_id) and bypasses AlertRequestMap.
                await service.sendAlertToUK(alertData, { engineerRequired: true, verificationId: 99 });

                expect(overrideFromLastEnqueue()).toBe('critical');
            });

            it('reopen, legacy Russian rule.uk_urgency, no bump → mapped key', async () => {
                setup({ uk_category: 'plumbing', uk_urgency: 'Срочная', reopen_urgency_bump: false });

                await service.sendAlertToUK(reopenAlert);

                expect(overrideFromLastEnqueue()).toBe('high');
            });

            it('reopen, Russian "Срочная" + bump → "critical" (one tier up, capped)', async () => {
                setup({ uk_category: 'plumbing', uk_urgency: 'Срочная', reopen_urgency_bump: true });

                await service.sendAlertToUK(reopenAlert);

                expect(overrideFromLastEnqueue()).toBe('critical');
            });

            it('reopen, already-key rule.uk_urgency "high" + bump → "critical"', async () => {
                setup({ uk_category: 'plumbing', uk_urgency: 'high', reopen_urgency_bump: true });

                await service.sendAlertToUK(reopenAlert);

                expect(overrideFromLastEnqueue()).toBe('critical');
            });

            it('reopen, "Критическая" + bump stays capped at "critical"', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'Критическая', reopen_urgency_bump: true });

                await service.sendAlertToUK(reopenAlert);

                expect(overrideFromLastEnqueue()).toBe('critical');
            });

            // [severity→urgency gap fix] On a plain alert.created we now carry the
            // per-rule urgency in uk_urgency_override (a field UK already honors on
            // reopen/engineer/escalated). Previously this was null, so UK fell back
            // to deriving urgency from severity (WARNING→low), ignoring our rule's
            // intended urgency. Now the rule's urgency is normalized to a key and
            // shipped, so UK uses our value as-is.
            it('non-reopen, non-engineer → rule urgency key (legacy Russian normalized)', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'Средняя' });

                await service.sendAlertToUK(alertData);

                expect(overrideFromLastEnqueue()).toBe('medium');
            });

            it('non-reopen, already-key rule.uk_urgency "high" → "high"', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'high' });

                await service.sendAlertToUK(alertData);

                expect(overrideFromLastEnqueue()).toBe('high');
            });

            it('non-reopen, unknown rule.uk_urgency → null (never ship garbage; UK falls back to severity)', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'totally-bogus' });

                await service.sendAlertToUK(alertData);

                expect(overrideFromLastEnqueue()).toBeNull();
            });

            it('reopen, unknown urgency value → null override (never ship garbage)', async () => {
                setup({ uk_category: 'electricity', uk_urgency: 'totally-bogus', reopen_urgency_bump: false });

                await service.sendAlertToUK(reopenAlert);

                expect(overrideFromLastEnqueue()).toBeNull();
            });
        });
    });

    // -------------------------------------------------------------------------
    // handleRequestWebhook
    // -------------------------------------------------------------------------
    describe('handleRequestWebhook()', () => {
        const basePayload = {
            event_id: 'aabbccdd-1122-3344-5566-778899001122',
            event: 'request.status_changed',
            request: {
                request_number: 'REQ-100',
                status: 'Принято'
            }
        };

        beforeEach(() => {
            IntegrationLog.create.mockResolvedValue({ id: 10 });
            IntegrationLog.updateStatus.mockResolvedValue({});
        });

        it('creates pending log entry and invalidates cache', async () => {
            AlertRequestMap.findByRequestNumber.mockResolvedValue(null);

            await service.handleRequestWebhook(basePayload);

            expect(IntegrationLog.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    event_id: basePayload.event_id,
                    direction: 'from_uk',
                    entity_type: 'request',
                    status: 'pending'
                })
            );
        });

        it('skips on duplicate event_id (UNIQUE violation)', async () => {
            const uniqueError = new Error('duplicate key');
            uniqueError.code = '23505';
            IntegrationLog.create.mockRejectedValue(uniqueError);
            IntegrationLog.reclaimByEventId.mockResolvedValue(null);
            IntegrationLog.findByEventId.mockResolvedValue({ id: 7, status: 'success' });

            await service.handleRequestWebhook(basePayload);

            expect(IntegrationLog.reclaimByEventId).toHaveBeenCalledWith(basePayload.event_id);
            expect(AlertRequestMap.findByRequestNumber).not.toHaveBeenCalled();
        });

        it('[U-03] событие ещё обрабатывается — отказ, а не молчаливый пропуск', async () => {
            IntegrationLog.create.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));
            IntegrationLog.reclaimByEventId.mockResolvedValue(null);
            IntegrationLog.findByEventId.mockResolvedValue({ id: 7, status: 'pending' });

            await expect(service.handleRequestWebhook(basePayload)).rejects.toMatchObject({ code: 'EVENT_IN_PROGRESS' });
            expect(AlertRequestMap.findByRequestNumber).not.toHaveBeenCalled();
        });

        // [Variant A — UK deterministic event_id contract, 2026-07-22]
        // A redelivery of an event whose earlier processing failed hits the
        // UNIQUE constraint on the leftover 'error' row. The handler must
        // atomically reclaim that row and reprocess instead of skipping.
        it("reclaims an 'error' row on UNIQUE violation and reprocesses the event", async () => {
            const uniqueError = new Error('duplicate key');
            uniqueError.code = '23505';
            IntegrationLog.create.mockRejectedValue(uniqueError);
            IntegrationLog.reclaimByEventId.mockResolvedValue({ id: 11, status: 'pending' });
            AlertRequestMap.findByRequestNumber.mockResolvedValue(null);

            await service.handleRequestWebhook(basePayload);

            expect(IntegrationLog.reclaimByEventId).toHaveBeenCalledWith(basePayload.event_id);
            expect(AlertRequestMap.findByRequestNumber).toHaveBeenCalledWith('REQ-100');
            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(11, 'success');
        });

        it('re-throws non-UNIQUE log creation errors', async () => {
            IntegrationLog.create.mockRejectedValue(new Error('DB down'));

            await expect(
                service.handleRequestWebhook(basePayload)
            ).rejects.toThrow('DB down');
        });

        // -------------------------------------------------------------------
        // [Sprint 9.1 / FIX-007] request.created matching by source_event_id.
        //
        // UK Phase 2 emits `request.created` with `source_event_id` echoed
        // from our `event_id` (= AlertRequestMap.idempotency_key). We must
        // match the mapping and fill `uk_request_number` so subsequent
        // `request.status_changed` events can find it via findByRequestNumber.
        // -------------------------------------------------------------------

        it('request.created with source_event_id → matches mapping and fills uk_request_number', async () => {
            const payload = {
                ...basePayload,
                event: 'request.created',
                request: {
                    request_number: 'REQ-200',
                    source_event_id: 'idemp-key-abc'
                }
            };
            AlertRequestMap.findByIdempotencyKey.mockResolvedValue({
                id: 77,
                idempotency_key: 'idemp-key-abc',
                infrasafe_alert_id: 555
            });
            AlertRequestMap.markSent.mockResolvedValue({});

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.findByIdempotencyKey).toHaveBeenCalledWith('idemp-key-abc');
            expect(AlertRequestMap.markSent).toHaveBeenCalledWith(77, 'REQ-200');
            // findByRequestNumber should NOT be called on request.created — only on status_changed
            expect(AlertRequestMap.findByRequestNumber).not.toHaveBeenCalled();
            // Integration log marked success (fall-through after request.created branch)
            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
        });

        it('request.created without source_event_id → logs only, no mapping lookup (manual UK request)', async () => {
            const payload = {
                ...basePayload,
                event: 'request.created',
                request: { request_number: 'REQ-MANUAL-1' }
            };

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.findByIdempotencyKey).not.toHaveBeenCalled();
            expect(AlertRequestMap.markSent).not.toHaveBeenCalled();
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining('manual UK request')
            );
            // Still marks log success — webhook was processed cleanly
            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
        });

        it('request.created with unknown source_event_id → debug log, no markSent', async () => {
            const payload = {
                ...basePayload,
                event: 'request.created',
                request: {
                    request_number: 'REQ-STALE-1',
                    source_event_id: 'idemp-unknown'
                }
            };
            AlertRequestMap.findByIdempotencyKey.mockResolvedValue(null);

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.findByIdempotencyKey).toHaveBeenCalledWith('idemp-unknown');
            expect(AlertRequestMap.markSent).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('no AlertRequestMap for source_event_id')
            );
            // Still marks log success — webhook processed without errors
            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
        });

        // [request.reconcile — UK contract 2026-07-23] UK's reconcile loop
        // re-sends requests our inventory doesn't know. UK-originated requests
        // have no ARM row (infrasafe_alert_id NOT NULL forbids one) → upsert
        // into uk_requests instead. Requests that DO have an ARM row follow
        // the status_changed path (criterion c — update, don't duplicate).
        describe('request.reconcile', () => {
            const reconcilePayload = {
                event_id: 'ccddeeff-3344-5566-7788-990011223344',
                event: 'request.reconcile',
                request: {
                    request_number: '260723-014',
                    status: 'Принято',
                    building_external_id: '3f2a9c1e-1111-2222-3333-b6c4d5e6f7a8'
                }
            };

            it('no ARM mapping → upserts into uk_requests and marks log success', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue(null);
                UkRequest.reconcile.mockResolvedValue({ id: 1 });

                await service.handleRequestWebhook(reconcilePayload);

                expect(UkRequest.reconcile).toHaveBeenCalledWith({
                    requestNumber: '260723-014',
                    status: 'Принято',
                    buildingExternalId: '3f2a9c1e-1111-2222-3333-b6c4d5e6f7a8'
                });
                expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
                expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
            });

            it('null building_external_id passes through as null (yard/legacy)', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue(null);
                UkRequest.reconcile.mockResolvedValue({ id: 2 });

                await service.handleRequestWebhook({
                    ...reconcilePayload,
                    request: { ...reconcilePayload.request, building_external_id: null }
                });

                expect(UkRequest.reconcile).toHaveBeenCalledWith(
                    expect.objectContaining({ buildingExternalId: null })
                );
            });

            it('existing ARM row → updates it via the status_changed path, no uk_requests row (criterion c)', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 30,
                    infrasafe_alert_id: 300
                });
                AlertRequestMap.updateStatus.mockResolvedValue({});
                AlertRequestMap.areAllTerminal.mockResolvedValue(false);

                await service.handleRequestWebhook(reconcilePayload);

                expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(30, 'resolved');
                expect(UkRequest.reconcile).not.toHaveBeenCalled();
            });

            it('terminal reconcile over ARM row with all mappings terminal → emits UK_REQUEST_RESOLVED (heals missed status_changed)', async () => {
                const alertEvents = require('../../../src/events/alertEvents');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 31,
                    infrasafe_alert_id: 301
                });
                AlertRequestMap.updateStatus.mockResolvedValue({});
                AlertRequestMap.areAllTerminal.mockResolvedValue(true);

                const listener = jest.fn();
                alertEvents.once(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                await service.handleRequestWebhook(reconcilePayload);

                expect(listener).toHaveBeenCalledWith({ alertId: 301 });
            });

            // [review fix] Reconcile is a periodic full-state replay: a stale
            // non-terminal snapshot must not regress a terminal ARM mapping,
            // and an unchanged status must not re-run the resolve flow.
            it('stale non-terminal reconcile over a terminal ARM row → no downgrade, no emit', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 32,
                    infrasafe_alert_id: 302,
                    status: 'resolved'
                });

                await service.handleRequestWebhook({
                    ...reconcilePayload,
                    request: { ...reconcilePayload.request, status: 'В работе' }
                });

                expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
                expect(AlertRequestMap.areAllTerminal).not.toHaveBeenCalled();
                expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
            });

            it('no-op reconcile (mapping already at the same status) → no update, no resolve re-emit', async () => {
                const alertEvents = require('../../../src/events/alertEvents');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 33,
                    infrasafe_alert_id: 303,
                    status: 'resolved'
                });
                // [A-04] Предпосылка стала ЯВНОЙ: «тишина» здесь верна только
                // для ЗАКРЫТОГО алерта. Если он остался открытым, reconcile
                // обязан повторить resolve — иначе алерт навсегда `active`.
                // Пустая выборка = алерт не в открытых статусах.
                db.query.mockResolvedValue({ rows: [] });
                const listener = jest.fn();
                alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                // 'Принято' maps to 'resolved' — same as the mapping's status.
                await service.handleRequestWebhook(reconcilePayload);
                alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
                expect(listener).not.toHaveBeenCalled();
                expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
            });

            // [A-04] Обратный путь: ARM помечается `resolved` ДО асинхронного
            // resolveAlert, а тот на ошибке БД или VERIFY_LOCK_BUSY только
            // пишет в лог. Дальше reconcile видит mapping уже в целевом статусе
            // и делает no-op — то есть алерт остаётся `active` НАВСЕГДА:
            // verification и reopen не запускаются никогда.
            //
            // Признак «не доделано» — сам алерт: если он всё ещё открыт, а УК
            // считает заявку закрытой, reconcile обязан повторить.
            it('[A-04] mapping resolved, но алерт ещё открыт → reconcile ПОВТОРЯЕТ resolve', async () => {
                const alertEvents = require('../../../src/events/alertEvents');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 40,
                    infrasafe_alert_id: 400,
                    status: 'resolved'
                });
                // Алерт 400 всё ещё открыт — прошлый resolveAlert не доехал.
                db.query.mockResolvedValue({ rows: [{ status: 'active' }] });
                // [N-06] Заявка у алерта одна — все его заявки закрыты.
                AlertRequestMap.areAllTerminal.mockResolvedValue(true);

                const listener = jest.fn();
                alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);
                await service.handleRequestWebhook(reconcilePayload);
                alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                expect(listener).toHaveBeenCalledWith({ alertId: 400 });
                // Статус маппинга менять не за что — он уже целевой.
                expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
            });

            // [N-06] Хвост A-04. Многодомный алерт (авария трансформатора на два
            // дома) даёт две заявки: A и B. Обычная ветка закрывает алерт, только
            // когда ВСЕ его заявки терминальны (areAllTerminal). Ветка повтора
            // этой проверки не делала: очередной reconcile по уже закрытой A
            // закрывал алерт, пока по дому B работа ещё шла.
            it('[N-06] повтор resolve не закрывает многодомный алерт, пока открыта другая заявка', async () => {
                const alertEvents = require('../../../src/events/alertEvents');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 42,
                    infrasafe_alert_id: 402,
                    status: 'resolved'
                });
                db.query.mockResolvedValue({ rows: [{ status: 'active' }] });
                // Заявка B того же алерта ещё в работе.
                AlertRequestMap.areAllTerminal.mockResolvedValue(false);

                const listener = jest.fn();
                alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);
                await service.handleRequestWebhook(reconcilePayload);
                alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                expect(AlertRequestMap.areAllTerminal).toHaveBeenCalledWith(402);
                expect(listener).not.toHaveBeenCalled();
                expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
                expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
            });

            it('[A-04] mapping resolved и алерт закрыт → по-прежнему тишина', async () => {
                // Это ровно тот шум, который убирал review-фикс 2026-07-23:
                // повторный resolveAlert по давно закрытому алерту.
                const alertEvents = require('../../../src/events/alertEvents');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 41,
                    infrasafe_alert_id: 401,
                    status: 'resolved'
                });
                // Запрос сам фильтрует `status IN ('active','acknowledged')`,
                // поэтому «алерт закрыт» — это ПУСТАЯ выборка, а не строка с
                // другим статусом.
                db.query.mockResolvedValue({ rows: [] });

                const listener = jest.fn();
                alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);
                await service.handleRequestWebhook(reconcilePayload);
                alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                expect(listener).not.toHaveBeenCalled();
            });

            it('[A-04] статус алерта не прочитался → не повторяем, но говорим в лог', async () => {
                // Неизвестность трактуется как «не повторять»: иначе сбойное
                // чтение превратилось бы в шторм повторов на каждом цикле.
                // Молчать при этом нельзя — отсюда предупреждение.
                const alertEvents = require('../../../src/events/alertEvents');
                const logger = require('../../../src/utils/logger');
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 42,
                    infrasafe_alert_id: 402,
                    status: 'resolved'
                });
                db.query.mockRejectedValue(new Error('БД недоступна'));

                const listener = jest.fn();
                alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);
                await service.handleRequestWebhook(reconcilePayload);
                alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

                expect(listener).not.toHaveBeenCalled();
                expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('402'));
            });

            it('status_changed still updates a terminal mapping (guard is reconcile-scoped)', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue({
                    id: 34,
                    infrasafe_alert_id: 304,
                    status: 'resolved'
                });
                AlertRequestMap.updateStatus.mockResolvedValue({});
                AlertRequestMap.areAllTerminal.mockResolvedValue(false);

                await service.handleRequestWebhook({
                    event_id: 'ddeeff00-4455-6677-8899-001122334455',
                    event: 'request.status_changed',
                    request: { request_number: '260723-014', status: 'В работе' }
                });

                expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(34, 'active');
            });

            it('upsert failure → marks integration_log error and rethrows (variant A retry path)', async () => {
                AlertRequestMap.findByRequestNumber.mockResolvedValue(null);
                UkRequest.reconcile.mockRejectedValue(new Error('DB down'));

                await expect(service.handleRequestWebhook(reconcilePayload))
                    .rejects.toThrow('DB down');

                expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'error', 'DB down');
            });
        });

        it('updates mapping to resolved on terminal status (Принято)', async () => {
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 20,
                infrasafe_alert_id: 200
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(false);

            await service.handleRequestWebhook(basePayload);

            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(20, 'resolved');
        });

        it('updates mapping to active on non-terminal status', async () => {
            const payload = {
                ...basePayload,
                request: { request_number: 'REQ-100', status: 'В работе' }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 20,
                infrasafe_alert_id: 200
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(20, 'active');
        });

        // Phase 7: instead of directly calling alertService.resolveAlert,
        // ukIntegrationService now emits `uk.request.resolved` on the
        // central event bus; alertService subscribes to that event at
        // module-load time. These tests verify the event emission rather
        // than the downstream resolveAlert invocation (the alertService
        // listener is covered in alertServiceCoverage.test.js).
        it('emits uk.request.resolved when all requests are terminal', async () => {
            const alertEvents = require('../../../src/events/alertEvents');
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 20,
                infrasafe_alert_id: 200
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(true);

            const listener = jest.fn();
            alertEvents.once(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

            await service.handleRequestWebhook(basePayload);

            expect(listener).toHaveBeenCalledWith({ alertId: 200 });
        });

        it('does not emit uk.request.resolved when not all requests are terminal', async () => {
            const alertEvents = require('../../../src/events/alertEvents');
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 20,
                infrasafe_alert_id: 200
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(false);

            const listener = jest.fn();
            alertEvents.on(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

            await service.handleRequestWebhook(basePayload);
            alertEvents.off(alertEvents.EVENTS.UK_REQUEST_RESOLVED, listener);

            expect(listener).not.toHaveBeenCalled();
        });

        it('does nothing to mapping when no ARM found (manual UK request or stale)', async () => {
            // [Sprint 9.2.1] Earlier behavior: early return → integration_log stays pending.
            // New behavior: log debug, fall through to integration_log.success.
            AlertRequestMap.findByRequestNumber.mockResolvedValue(null);

            await service.handleRequestWebhook(basePayload);

            expect(AlertRequestMap.updateStatus).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith(
                expect.stringContaining('no mapping for request REQ-100')
            );
            // [U-20] Статус известной ручной заявки обновляется.
            expect(UkRequest.updateStatus).toHaveBeenCalledWith('REQ-100', basePayload.request.status);
            // Sprint 9.2.1: log is now marked success even on no-mapping path
            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(10, 'success');
        });

        it('handles terminal status Отменена', async () => {
            const payload = {
                ...basePayload,
                request: { request_number: 'REQ-100', status: 'Отменена' }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 30,
                infrasafe_alert_id: 300
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(false);

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(30, 'resolved');
        });

        // -------------------------------------------------------------------
        // [Sprint 9.2 / FIX-007] Accept `new_status` (UK Phase 2 payload
        // shape) as alias for `status` on request.status_changed events.
        //
        // UK ARCH-113 emits `{old_status, new_status}` — our Sprint 8 spec
        // defined a single `status` field. The validator + handler now
        // accept either; when both present, `new_status` wins.
        // -------------------------------------------------------------------

        it('accepts new_status field as alias for status (UK Phase 2 payload)', async () => {
            const payload = {
                ...basePayload,
                request: {
                    request_number: 'REQ-100',
                    old_status: 'В работе',
                    new_status: 'Принято'
                }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 40,
                infrasafe_alert_id: 400
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(false);

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(40, 'resolved');
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining('uk_status=Принято')
            );
        });

        it('prefers new_status over status when both are present', async () => {
            const payload = {
                ...basePayload,
                request: {
                    request_number: 'REQ-100',
                    status: 'В работе',           // legacy field — non-terminal
                    new_status: 'Принято'         // UK Phase 2 field — terminal
                }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 50,
                infrasafe_alert_id: 500
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});
            AlertRequestMap.areAllTerminal.mockResolvedValue(false);

            await service.handleRequestWebhook(payload);

            // new_status wins → terminal → resolved (not 'active' from status)
            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(50, 'resolved');
        });

        it('non-terminal new_status updates mapping to active', async () => {
            const payload = {
                ...basePayload,
                request: {
                    request_number: 'REQ-100',
                    old_status: 'Новая',
                    new_status: 'В работе'
                }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue({
                id: 60,
                infrasafe_alert_id: 600
            });
            AlertRequestMap.updateStatus.mockResolvedValue({});

            await service.handleRequestWebhook(payload);

            expect(AlertRequestMap.updateStatus).toHaveBeenCalledWith(60, 'active');
        });

        it('marks log as error and re-throws on processing failure', async () => {
            AlertRequestMap.findByRequestNumber.mockRejectedValue(new Error('Query failed'));

            await expect(
                service.handleRequestWebhook(basePayload)
            ).rejects.toThrow('Query failed');

            expect(IntegrationLog.updateStatus).toHaveBeenCalledWith(
                10, 'error', 'Query failed'
            );
        });

        it('truncates entity_id to 50 characters', async () => {
            const longNumber = 'R'.repeat(60);
            const payload = {
                ...basePayload,
                request: { request_number: longNumber, status: 'В работе' }
            };
            AlertRequestMap.findByRequestNumber.mockResolvedValue(null);

            await service.handleRequestWebhook(payload);

            expect(IntegrationLog.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    entity_id: longNumber.slice(0, 50)
                })
            );
        });
    });

    // -------------------------------------------------------------------------
    // getRequestCounts
    //
    // Sprint 9 / FIX-007 O4: source switched from UK API to local
    // alert_request_map aggregation. UK confirmed they won't implement
    // /requests/counts-by-building; counts are built from inbound
    // request.* webhook events (with ARCH-113 under-count caveat).
    // -------------------------------------------------------------------------
    describe('getRequestCounts()', () => {
        it('returns empty object when integration is disabled', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(false);

            const result = await service.getRequestCounts();

            expect(result).toEqual({ buildings: {} });
            expect(db.query).not.toHaveBeenCalled();
        });

        it('aggregates open mappings from alert_request_map', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({
                rows: [
                    { external_id: 'ext-1', count: 5 },
                    { external_id: 'ext-2', count: 2 }
                ]
            });

            const result = await service.getRequestCounts();

            expect(result).toEqual({ buildings: { 'ext-1': 5, 'ext-2': 2 } });
            const sql = db.query.mock.calls[0][0];
            expect(sql).toMatch(/FROM alert_request_map/);
            expect(sql).toMatch(/status IN \('pending', 'sent', 'active'\)/);
        });

        // [request.reconcile — 2026-07-23] Counters union uk_requests with a
        // parameterized UK terminal-status list (single shared constant, no
        // vocabulary triplication in SQL literals).
        it('unions uk_requests (non-terminal, deduped by number) with parameterized terminal list', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            await service.getRequestCounts();

            const [sql, params] = db.query.mock.calls[0];
            expect(sql).toMatch(/FROM uk_requests/);
            expect(sql).toMatch(/NOT EXISTS/i);
            expect(params).toEqual([['Принято', 'Отменена']]);
        });

        // [migration 039] An archived ARM row can still carry status='active'
        // (e.g. the 260528-002 orphan) — the counters must skip it.
        it('excludes archived ARM rows from counts', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            await service.getRequestCounts();

            expect(db.query.mock.calls[0][0]).toMatch(/archived_at IS NULL/);
        });

        it('returns cached result within TTL window', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({
                rows: [{ external_id: 'ext-1', count: 5 }]
            });

            await service.getRequestCounts();
            const result = await service.getRequestCounts();

            expect(result).toEqual({ buildings: { 'ext-1': 5 } });
            // db.query called only once due to 60s cache
            expect(db.query).toHaveBeenCalledTimes(1);
        });

        it('returns empty object on DB error (graceful degradation)', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockRejectedValue(new Error('DB timeout'));

            const result = await service.getRequestCounts();

            expect(result).toEqual({ buildings: {} });
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('getRequestCounts error')
            );
        });

        it('returns empty when no open mappings exist', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            const result = await service.getRequestCounts();

            expect(result).toEqual({ buildings: {} });
        });
    });

    // -------------------------------------------------------------------------
    // getBuildingRequests
    //
    // Sprint 9 / FIX-007 O4: same data source switch as getRequestCounts.
    // Returns AlertRequestMap rows in `{requests: [...]}` envelope.
    // -------------------------------------------------------------------------
    describe('getBuildingRequests()', () => {
        const validUUID = '550e8400-e29b-41d4-a716-446655440000';

        // [review fix] ARM and uk_requests both use SERIAL ids — the union
        // must carry a source discriminator so numerically colliding ids
        // can't be mistaken for the same record by a consumer.
        it('unions uk_requests with a source discriminator and parameterized terminal list', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            await service.getBuildingRequests(validUUID);

            const [sql, params] = db.query.mock.calls[0];
            expect(sql).toMatch(/'arm' AS source/);
            expect(sql).toMatch(/'uk' AS source/);
            expect(sql).toMatch(/FROM uk_requests/);
            expect(sql).toMatch(/archived_at IS NULL/);
            expect(params).toEqual([validUUID, 3, ['Принято', 'Отменена']]);
        });

        it('returns empty when externalId is null', async () => {
            const result = await service.getBuildingRequests(null);
            expect(result).toEqual({ requests: [] });
        });

        it('returns empty for invalid UUID format', async () => {
            const result = await service.getBuildingRequests('not-a-uuid');
            expect(result).toEqual({ requests: [] });
        });

        it('returns empty when integration is disabled', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(false);

            const result = await service.getBuildingRequests(validUUID);

            expect(result).toEqual({ requests: [] });
            expect(db.query).not.toHaveBeenCalled();
        });

        it('queries alert_request_map with default limit 3', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({
                rows: [{ id: 1, uk_request_number: 'REQ-1', status: 'sent' }]
            });

            const result = await service.getBuildingRequests(validUUID);

            expect(result.requests).toHaveLength(1);
            expect(result.requests[0]).toMatchObject({ uk_request_number: 'REQ-1' });
            const [sql, params] = db.query.mock.calls[0];
            expect(sql).toMatch(/FROM alert_request_map/);
            expect(sql).toMatch(/building_external_id = \$1/);
            // [2026-07-23] third param = shared UK terminal-status list for
            // the uk_requests union branch.
            expect(params).toEqual([validUUID, 3, ['Принято', 'Отменена']]);
        });

        it('respects custom limit', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            await service.getBuildingRequests(validUUID, 10);

            const params = db.query.mock.calls[0][1];
            expect(params[1]).toBe(10);
        });

        it('clamps limit to [1, 50]', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({ rows: [] });

            await service.getBuildingRequests(validUUID, 999);
            expect(db.query.mock.calls[0][1][1]).toBe(50);

            db.query.mockClear();
            await service.getBuildingRequests(validUUID, 0);
            expect(db.query.mock.calls[0][1][1]).toBe(3); // 0 → NaN → default 3
        });

        it('returns empty on DB error (graceful degradation)', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockRejectedValue(new Error('Network error'));

            const result = await service.getBuildingRequests(validUUID);

            expect(result).toEqual({ requests: [] });
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining('getBuildingRequests error')
            );
        });
    });

    // -------------------------------------------------------------------------
    // invalidateRequestCache
    // -------------------------------------------------------------------------
    describe('invalidateRequestCache()', () => {
        it('clears the internal request counts cache', async () => {
            IntegrationConfig.isEnabled.mockResolvedValue(true);
            db.query.mockResolvedValue({
                rows: [{ external_id: 'ext-1', count: 3 }]
            });

            await service.getRequestCounts();
            expect(db.query).toHaveBeenCalledTimes(1);

            service.invalidateRequestCache();

            await service.getRequestCounts();
            expect(db.query).toHaveBeenCalledTimes(2);
        });

        it('resets cache time to 0', () => {
            service._requestCountsCacheTime = Date.now();
            service._requestCountsCache = { buildings: {} };

            service.invalidateRequestCache();

            expect(service._requestCountsCache).toBeNull();
            expect(service._requestCountsCacheTime).toBe(0);
        });
    });
});
