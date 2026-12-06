'use strict';

/**
 * [P1-14 split] InfraSafe → UK alert forwarding (outbound).
 *
 * Owns:
 *   - sendAlertToUK — matches an alert to an AlertRule, resolves affected
 *     buildings, creates a UK request per building with idempotent mapping.
 *     Never throws — InfraSafe must keep working even when UK integration
 *     fails.
 *   - resolveBuildingIds — SQL join from infrastructure_id+type to the
 *     affected buildings (transformer / controller / water_source /
 *     heat_source). Honours uk_deleted_at to skip soft-deleted buildings.
 *
 * Module-level event subscription:
 *   - Listens to alertEvents.ALERT_CREATED — when alertService emits a new
 *     alert, this listener gates on isEnabled() and forwards to UK. Failure
 *     is appended to infrastructure_alerts.data.notification_failures so
 *     operators see UK forwarding errors in the alert detail view.
 *
 * Cross-module dependencies:
 *   - configProxy.isEnabled   — gate before any UK API call.
 *   - webhookVerifier.logEvent — write an entry to integration_log for
 *     each forward attempt (success or failure).
 */

const crypto = require('crypto');
const AlertRequestMap = require('../../models/AlertRequestMap');
const UkOutbox = require('../../models/UkOutbox');
const logger = require('../../utils/logger');
const envFlags = require('../../utils/envFlags');
const alertEvents = require('../../events/alertEvents');
const { trackInflight } = require('../../utils/workerStop');

const configProxy = require('./configProxy');
const webhookVerifier = require('./webhookVerifier');

// [Sprint 9 / FIX-007] Master gate for the new HMAC-webhook sender.
// When false, sendAlertToUK skips outbox.enqueue entirely (no event lost
// — AlertRequestMap row stays at 'pending' for the next attempt). Default
// false until UK Phase 2 lands + secret rotation completes.
// [A-18] Через общий парсер. Здесь дефекта НЕ было — оба варианта ('true' и
// '1') разбирались верно, — но это был пятый по счёту самодельный разбор одного
// и того же вида настройки. Именно из такого размножения и вырос A-18: четыре
// места из пяти разошлись, и разошлись молча.
const _isWebhookSenderEnabled = () => envFlags.isEnabled('UK_USE_WEBHOOK_SENDER');

// [UK contract 2026-06] Canonical urgency on the wire is a key, not Russian:
//   low | medium | high | critical
// The DB column alert_rules.uk_urgency may still hold legacy Russian strings
// (Обычная/Средняя/Срочная/Критическая) until migration 032 backfills them, and
// admins type the value free-form (no enum constraint). So we normalize to a key
// at send time: this keeps the outbound payload key-only regardless of what is
// stored, and tolerates both formats during the transition window.
const URGENCY_KEYS = Object.freeze(['low', 'medium', 'high', 'critical']);
const RU_URGENCY_TO_KEY = Object.freeze({
    'Обычная': 'low',
    'Средняя': 'medium',
    'Срочная': 'high',
    'Критическая': 'critical'
});

// Normalize any stored urgency value to a canonical key, or null if unknown.
// Accepts already-canonical keys (case-insensitive) and legacy Russian strings.
// Unknown → null so we never ship garbage UK can't map.
function toUrgencyKey(value) {
    if (value == null) return null;
    const raw = String(value).trim();
    const lower = raw.toLowerCase();
    if (URGENCY_KEYS.includes(lower)) return lower;
    if (Object.prototype.hasOwnProperty.call(RU_URGENCY_TO_KEY, raw)) return RU_URGENCY_TO_KEY[raw];
    return null;
}

// [Sprint 10 PR-3] Reopen-bump: one tier up per reopen, capped at 'critical'.
// Operates on canonical keys; normalizes first so legacy Russian rows bump too.
function bumpUrgency(current) {
    const key = toUrgencyKey(current);
    if (!key) return null; // unknown urgency — no override rather than guess
    const idx = URGENCY_KEYS.indexOf(key);
    return URGENCY_KEYS[Math.min(idx + 1, URGENCY_KEYS.length - 1)];
}

class UKAlertForwarder {
    /**
     * Resolve building IDs affected by an infrastructure alert.
     * Returns an empty array on unknown infrastructure_type or DB error.
     *
     * [N-07] `throwOnError: true` пробрасывает ошибку БД вместо пустого списка.
     * Форвардеру пустота на сбое годится (он просто никого не уведомит), а
     * сверяющему проходу A-03 — нет: из `[]` он делал терминальный вывод
     * «адресата нет», и временный сбой навсегда оставлял аварию без заявки.
     * Неизвестный тип остаётся пустым списком и с опцией — это состояние
     * постоянное, а не сбой.
     *
     * @param {number|string} infrastructureId
     * @param {string} infrastructureType
     * @param {{ throwOnError?: boolean }} [options]
     */
    async resolveBuildingIds(infrastructureId, infrastructureType, { throwOnError = false } = {}) {
        const queries = {
            transformer: `SELECT building_id, external_id FROM buildings
                          WHERE (primary_transformer_id = $1 OR backup_transformer_id = $1)
                            AND uk_deleted_at IS NULL`,
            controller:  `SELECT b.building_id, b.external_id FROM controllers c
                          JOIN buildings b ON b.building_id = c.building_id
                          WHERE c.controller_id = $1 AND b.uk_deleted_at IS NULL`,
            water_source: `SELECT building_id, external_id FROM buildings
                           WHERE cold_water_source_id = $1 AND uk_deleted_at IS NULL`,
            heat_source:  `SELECT building_id, external_id FROM buildings
                           WHERE heat_source_id = $1 AND uk_deleted_at IS NULL`
        };

        const sql = queries[infrastructureType];
        if (!sql) {
            logger.warn(`resolveBuildingIds: unknown infrastructure_type '${infrastructureType}'`);
            return [];
        }

        try {
            const db = require('../../config/database');
            const result = await db.query(sql, [infrastructureId]);
            return result.rows;
        } catch (error) {
            logger.error(`resolveBuildingIds error: ${error.message}`);
            if (throwOnError) throw error;
            return [];
        }
    }

    /**
     * Forward an alert to UK as request(s). Called by the ALERT_CREATED
     * listener (below) or, in tests, directly. Never throws.
     *
     * @param {object} alertData
     * @param {object} [options]
     * @param {boolean} [options.engineerRequired=false] - When true, the
     *   outbound payload uses event="alert.engineer_required" and adds
     *   `engineer_required_reason` + hardcoded urgency override per Sprint 10
     *   spec §2.4 (category override dropped 2026-10-27: UK hard-routes this
     *   event to «Инженерный разбор» itself and ignores ours). Triggered by the ALERT_ENGINEER_REQUIRED
     *   listener (below) after the verification worker hits a chain's
     *   max_reopens_per_24h ceiling.
     */
    // [AUD-001 PR-B Step 5b] Deterministic, AlertRequestMap-free event_id for an
    // engineer escalation. The alert.created path keys idempotency on a random
    // UUID stored in AlertRequestMap; the engineer path has NO mapping (it's a
    // notification, not a new request-mapping), so we derive a stable UUIDv5-
    // style id from (verificationId, building) — re-emits of the same escalation
    // collapse to the same outbox row (ON CONFLICT DO NOTHING).
    _engineerEventId(verificationId, externalId) {
        const hash = crypto.createHash('sha1')
            .update(`engineer_required:${verificationId}:${externalId}`)
            .digest();
        const b = Buffer.from(hash.subarray(0, 16));
        b[6] = (b[6] & 0x0f) | 0x50; // version 5
        b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
        const h = b.toString('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    }

    /**
     * [AUD-001 PR-B Step 5b] Engineer-escalation enqueue — a path SEPARATE from
     * the per-building AlertRequestMap flow. The old code routed engineer events
     * through sendAlertToUK's mapping loop, where an existing mapping for the
     * SAME {alert,building} (the original alert's request) made it `continue` /
     * hit the UNIQUE(infrasafe_alert_id, building_external_id) — so the engineer
     * ticket NEVER reached UK. Here we:
     *   - touch NO AlertRequestMap (escalation is a notification, not a mapping)
     *   - use a deterministic event_id → durable idempotency via uk_outbox UNIQUE
     *   - enqueue ALWAYS (outside the UK_USE_WEBHOOK_SENDER gate): the engineer
     *     event has no pending-mapping to self-heal from, so the outbox IS its
     *     durable buffer until the drain worker is enabled
     * Returns true iff the target set (buildings WITH external_id) is non-empty
     * AND every target has a non-dead outbox row (PR-C revives dead rows).
     */
    async _enqueueEngineerEscalation(alertData, verificationId) {
        if (verificationId == null) {
            logger.warn(`engineer escalation alert ${alertData.alert_id}: missing verificationId — not enqueued`);
            return false;
        }
        const enabled = await configProxy.isEnabled();
        if (!enabled) return false;

        const AlertRule = require('../../models/AlertRule');
        const rule = await AlertRule.findByTypeAndSeverity(alertData.type, alertData.severity);
        if (!rule) {
            logger.debug(`engineer escalation alert ${alertData.alert_id}: no matching rule for ${alertData.type}/${alertData.severity}`);
            return false;
        }

        const buildings = await this.resolveBuildingIds(alertData.infrastructure_id, alertData.infrastructure_type);
        const targets = buildings.filter((b) => b.external_id);
        if (!targets.length) {
            logger.debug(`engineer escalation alert ${alertData.alert_id}: no buildings with external_id`);
            return false;
        }

        let allDelivered = true;
        for (const building of targets) {
            try {
                const eventId = this._engineerEventId(verificationId, building.external_id);
                const eventBody = this._buildAlertEventBody(alertData, building, eventId, rule, { engineerRequired: true });
                const enq = await UkOutbox.enqueue({ event_id: eventId, payload_body: eventBody });
                if (enq) {
                    await webhookVerifier.logEvent({
                        direction: 'to_uk',
                        entity_type: 'alert',
                        entity_id: String(alertData.alert_id),
                        action: 'alert.engineer_required.enqueued',
                        payload: { alert_id: alertData.alert_id, building_id: building.building_id, event_id: eventId },
                        status: 'pending'
                    }).catch((logErr) => logger.warn(`engineer escalation: integration_log write failed: ${logErr.message}`));
                    logger.info(`engineer escalation enqueued event_id=${eventId} for alert ${alertData.alert_id}, building ${building.building_id}`);
                } else {
                    // Duplicate (ON CONFLICT). Verify it's not dead — a blind ack
                    // would bury the escalation forever.
                    const existing = await UkOutbox.findByEventId(eventId);
                    if (!existing) {
                        allDelivered = false;
                        logger.warn(`engineer escalation event_id=${eventId} missing after ON CONFLICT — not delivered`);
                    } else if (existing.status === 'dead') {
                        // [AUD-001 PR-C] A previous send terminally failed. Resurrect
                        // the row (status→pending, attempt budget reset) so the drain
                        // retries it; the deterministic event_id means we never create
                        // a duplicate. Only a lost race (another worker already moved
                        // it) leaves allDelivered=false → caller records the failure.
                        const revived = await UkOutbox.reviveDead(eventId);
                        if (revived) {
                            logger.info(`engineer escalation event_id=${eventId} revived from dead → pending`);
                        } else {
                            allDelivered = false;
                            logger.warn(`engineer escalation event_id=${eventId} dead and reviveDead matched 0 rows — not delivered`);
                        }
                    } else {
                        logger.debug(`engineer escalation event_id=${eventId} already ${existing.status} (duplicate ok)`);
                    }
                }
            } catch (buildingError) {
                allDelivered = false;
                logger.error(`engineer escalation failed for building ${building.building_id}: ${buildingError.message}`);
            }
        }
        return allDelivered;
    }

    // [AUD-001 PR-B Step 5b] Canonical outbound alert body (extracted so the
    // engineer path and the alert.created path build byte-identical shapes; the
    // exact bytes are HMAC-signed at send time by ukWebhookClient).
    // [FE-119] Optional metric/infrastructure context shared by both payload
    // builders (escalation path here + the main alert.created loop in
    // sendAlertToUK). All fields are pass-throughs from alertData; `?? null`
    // gives a stable shape (key always present, null when N/A — 0 preserved).
    // UK reads these from the raw payload and ignores absent/null keys.
    _optionalMetricBlock(alertData) {
        return {
            infrastructure_type: alertData.infrastructure_type ?? null,
            infrastructure_id: alertData.infrastructure_id ?? null,
            infrastructure_label: alertData.infrastructure_label ?? null,
            metric_id: alertData.metric_id ?? null,
            metric_label: alertData.metric_label ?? null,
            metric_value: alertData.metric_value ?? null,
            metric_unit: alertData.metric_unit ?? null,
            metric_normal_min: alertData.metric_normal_min ?? null,
            metric_normal_max: alertData.metric_normal_max ?? null,
        };
    }

    _buildAlertEventBody(alertData, building, eventId, rule, { engineerRequired = false, escalated = false } = {}) {
        const isReopen = !!alertData.reopen_chain_id && (alertData.reopen_sequence || 1) > 1;
        const effectiveUrgency = (isReopen && rule.reopen_urgency_bump)
            ? bumpUrgency(rule.uk_urgency)
            : toUrgencyKey(rule.uk_urgency);
        let event = 'alert.created';
        if (engineerRequired) event = 'alert.engineer_required';
        else if (escalated) event = 'alert.escalated';
        // [AUD-006] escalate-in-place → UK upgrades the EXISTING request's urgency
        // by alert_id; the override carries the (CRITICAL) policy's urgency key.
        // [severity→urgency gap] On a plain alert.created we ALSO carry the per-rule
        // urgency (UK already honors this field). effectiveUrgency already resolves
        // to toUrgencyKey(rule.uk_urgency) for the non-reopen case (escalated +
        // fresh) and to the bumped key for a reopen, so a single branch covers
        // escalated / reopen / fresh. Unknown urgency → null (graceful fallback to
        // UK's severity-derived urgency).
        let urgencyOverride;
        if (engineerRequired) urgencyOverride = 'critical';
        else urgencyOverride = effectiveUrgency;
        return JSON.stringify({
            event_id: eventId,
            event,
            timestamp: new Date().toISOString(),
            alert: {
                external_id: building.external_id,
                type: alertData.type,
                severity: alertData.severity,
                message: alertData.message,
                alert_id: alertData.alert_id,
                created_at: alertData.created_at || new Date().toISOString(),
                correlation_id: alertData.correlation_id || null,
                ...this._optionalMetricBlock(alertData),
                reopen_chain_id: alertData.reopen_chain_id || null,
                reopen_sequence: alertData.reopen_sequence || 1,
                related_request_number: alertData.previous_uk_request_number || null,
                uk_urgency_override: urgencyOverride,
                // [2026-10-27] UK owns the category of alert.engineer_required
                // («Инженерный разбор» hard-wired, override ignored) and rejects
                // that category on any other event — so we never set it. Key
                // kept for a stable payload shape.
                uk_category_override: null,
                engineer_required_reason: engineerRequired ? 'max_reopens_per_24h' : null
            }
        });
    }

    // [AUD-006] Deterministic, AlertRequestMap-free event_id for a severity
    // escalation. Keyed on (alert_id, severity, building) — severity is in the key
    // so a WARNING→CRITICAL escalation never collides with a hypothetical earlier
    // escalation at a different severity. Re-emits collapse via uk_outbox UNIQUE.
    _escalationEventId(alertId, severity, externalId) {
        const hash = crypto.createHash('sha1')
            .update(`alert_escalated:${alertId}:${severity}:${externalId}`)
            .digest();
        const b = Buffer.from(hash.subarray(0, 16));
        b[6] = (b[6] & 0x0f) | 0x50; // version 5
        b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
        const h = b.toString('hex');
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    }

    /**
     * [AUD-006] Voltage escalate-in-place UK notification. Mirrors
     * _enqueueEngineerEscalation: NO AlertRequestMap (escalation is an urgency
     * upgrade on the EXISTING request, keyed by alert_id), deterministic event_id
     * for durable idempotency, enqueue ALWAYS (outside the UK_USE_WEBHOOK_SENDER
     * gate — the outbox is the durable buffer), reviveDead on a dead duplicate.
     * The `policy` is passed in by the caller (no re-lookup → no TOCTOU). The
     * UK_ESCALATION_NOTIFY flag + policy.enabled are gated by the caller; this
     * method still self-checks integration-enabled. Returns true iff every target
     * building (those with external_id) has a non-dead outbox row.
     */
    async enqueueEscalation(alertData, policy) {
        if (!policy) return false;
        const enabled = await configProxy.isEnabled();
        if (!enabled) return false;

        const buildings = await this.resolveBuildingIds(alertData.infrastructure_id, alertData.infrastructure_type);
        const targets = buildings.filter((b) => b.external_id);
        if (!targets.length) {
            logger.debug(`escalation alert ${alertData.alert_id}: no buildings with external_id`);
            return false;
        }

        let allDelivered = true;
        for (const building of targets) {
            try {
                const eventId = this._escalationEventId(alertData.alert_id, alertData.severity, building.external_id);
                const eventBody = this._buildAlertEventBody(alertData, building, eventId, policy, { escalated: true });
                const enq = await UkOutbox.enqueue({ event_id: eventId, payload_body: eventBody });
                if (enq) {
                    await webhookVerifier.logEvent({
                        direction: 'to_uk',
                        entity_type: 'alert',
                        entity_id: String(alertData.alert_id),
                        action: 'alert.escalated.enqueued',
                        payload: { alert_id: alertData.alert_id, building_id: building.building_id, event_id: eventId, severity: alertData.severity },
                        status: 'pending'
                    }).catch((logErr) => logger.warn(`escalation: integration_log write failed: ${logErr.message}`));
                    logger.info(`escalation enqueued event_id=${eventId} for alert ${alertData.alert_id}, building ${building.building_id}`);
                } else {
                    const existing = await UkOutbox.findByEventId(eventId);
                    if (!existing) {
                        allDelivered = false;
                        logger.warn(`escalation event_id=${eventId} missing after ON CONFLICT — not delivered`);
                    } else if (existing.status === 'dead') {
                        const revived = await UkOutbox.reviveDead(eventId);
                        if (revived) {
                            logger.info(`escalation event_id=${eventId} revived from dead → pending`);
                        } else {
                            allDelivered = false;
                            logger.warn(`escalation event_id=${eventId} dead and reviveDead matched 0 rows — not delivered`);
                        }
                    } else {
                        logger.debug(`escalation event_id=${eventId} already ${existing.status} (duplicate ok)`);
                    }
                }
            } catch (buildingError) {
                allDelivered = false;
                logger.error(`escalation enqueue failed for building ${building.building_id}: ${buildingError.message}`);
            }
        }
        return allDelivered;
    }

    async sendAlertToUK(alertData, options = {}) {
        const { engineerRequired = false, verificationId = null } = options;
        // [AUD-001 PR-B Step 5b] Engineer escalations take a dedicated path that
        // bypasses AlertRequestMap (the old shared path silently dropped them).
        if (engineerRequired) {
            try {
                return await this._enqueueEngineerEscalation(alertData, verificationId);
            } catch (error) {
                logger.error(`sendAlertToUK engineer escalation error: ${error.message}`);
                return false;
            }
        }
        // [CO-3] eventType убран: имя события ('alert.created') определяет сам
        // _buildAlertEventBody по флагам engineerRequired/escalated — держать
        // вторую копию значения ровно там, где мы устраняли вторую копию
        // сборки payload'а, было бы странно.
        const enqueueAction = 'alert.enqueued';
        try {
            const enabled = await configProxy.isEnabled();
            if (!enabled) return;

            const AlertRule = require('../../models/AlertRule');

            // 1. Match alert to rule
            const rule = await AlertRule.findByTypeAndSeverity(alertData.type, alertData.severity);
            if (!rule) {
                logger.debug(`sendAlertToUK: no matching rule for ${alertData.type}/${alertData.severity}`);
                return;
            }

            // 2. Resolve affected buildings
            const buildings = await this.resolveBuildingIds(alertData.infrastructure_id, alertData.infrastructure_type);
            if (!buildings.length) {
                logger.debug(`sendAlertToUK: no buildings found for ${alertData.infrastructure_type}:${alertData.infrastructure_id}`);
                return;
            }

            // [Sprint 9 / FIX-007] Master gate: skip the webhook path until
            // operator flips UK_USE_WEBHOOK_SENDER=true. Mappings stay at
            // 'pending' — next alert cycle will retry. This is the
            // safe-by-default state for prod until UK Phase 2 lands.
            const senderEnabled = _isWebhookSenderEnabled();
            // [A-03] Ленивый require — как в остальных методах файла: модуль
            // грузится до config/database в графе зависимостей.
            const db = require('../../config/database');

            // 3. For each affected building: ensure AlertRequestMap row,
            //    then enqueue an outbox event. The drain worker (see
            //    src/services/uk/ukOutboxService.js) sends to UK and
            //    transitions AlertRequestMap.status to 'sent' on 202/409.
            for (const building of buildings) {
                if (!building.external_id) {
                    logger.debug(`sendAlertToUK: building ${building.building_id} has no external_id, skipping`);
                    continue;
                }

                try {
                    // Check if mapping already exists (idempotency)
                    const existing = await AlertRequestMap.findByAlertAndBuilding(
                        alertData.alert_id, building.external_id
                    );

                    let mapping;
                    let idempotencyKey;
                    // [A-03] Уже поставлено в очередь той же транзакцией, что
                    // создала намерение — повторная постановка ниже не нужна.
                    let alreadyEnqueued = false;

                    if (existing && existing.status === 'sent') {
                        logger.debug(`sendAlertToUK: already sent for alert ${alertData.alert_id}, building ${building.building_id}`);
                        continue;
                    } else if (existing && existing.status === 'pending') {
                        mapping = existing;
                        idempotencyKey = existing.idempotency_key;
                    } else {
                        idempotencyKey = crypto.randomUUID();

                        // [A-03] Намерение и очередь пишутся ОДНОЙ транзакцией.
                        //
                        // Прежде это были две независимые записи: сначала
                        // `alert_request_map`, затем `uk_outbox`. Падение между
                        // ними (или отказ второй) оставляло намерение без
                        // очереди — и заявка в УК не уходила НИКОГДА: повторный
                        // алерт душит дедуп, а drain-воркер отсутствующую
                        // строку не восстанавливает. Активная авария молча
                        // оставалась без тикета.
                        //
                        // Тело события считается ДО транзакции: оно зависит
                        // только от alertData/building/ключа, а держать в
                        // транзакции лишнюю работу незачем.
                        const bodyForIntent = senderEnabled
                            ? this._buildAlertEventBody(alertData, building, idempotencyKey, rule, {})
                            : null;

                        if (senderEnabled) {
                            try {
                                await db.withTransaction(async (client) => {
                                    mapping = await AlertRequestMap.create({
                                        infrasafe_alert_id: alertData.alert_id,
                                        building_external_id: building.external_id,
                                        idempotency_key: idempotencyKey,
                                        status: 'pending'
                                    }, client);
                                    // Модель гасит 23505 и отдаёт null, но
                                    // транзакция после этого уже отравлена —
                                    // выходим наружу и разбираем гонку там.
                                    if (!mapping) {
                                        const raceError = new Error('ARM_RACE');
                                        raceError.armRace = true;
                                        throw raceError;
                                    }
                                    await UkOutbox.enqueue(
                                        { event_id: idempotencyKey, payload_body: bodyForIntent },
                                        client
                                    );
                                }, { context: 'alert→UK intent' });
                                alreadyEnqueued = true;
                            } catch (intentError) {
                                if (!intentError.armRace) throw intentError;
                                mapping = null;
                            }
                        } else {
                            // Отправитель спит: очереди нет намеренно, пишем
                            // только намерение — поведение не менялось.
                            mapping = await AlertRequestMap.create({
                                infrasafe_alert_id: alertData.alert_id,
                                building_external_id: building.external_id,
                                idempotency_key: idempotencyKey,
                                status: 'pending'
                            });
                        }

                        if (!mapping) {
                            const raceWinner = await AlertRequestMap.findByAlertAndBuilding(
                                alertData.alert_id, building.external_id
                            );
                            if (raceWinner && raceWinner.status === 'sent') continue;
                            if (raceWinner && raceWinner.status === 'pending') {
                                mapping = raceWinner;
                                idempotencyKey = raceWinner.idempotency_key;
                            } else {
                                continue;
                            }
                        }
                    }

                    if (!senderEnabled) {
                        // Mapping is created/reused; sender is dormant.
                        // When the flag flips later, the next alert cycle
                        // for this same {alert, building} pair finds the
                        // 'pending' mapping and re-enqueues (self-healing
                        // per D3 in the plan).
                        logger.debug(
                            `sendAlertToUK: webhook sender disabled, mapping ` +
                            `${mapping.id} stays pending`
                        );
                        continue;
                    }

                    // [CO-3] Единственный источник байтов исходящего payload'а.
                    // Раньше здесь стоял второй, независимый экземпляр той же
                    // сборки JSON, хотя _buildAlertEventBody документирован как
                    // канонический для ОБОИХ путей. Байты важны буквально:
                    // ukWebhookClient подписывает HMAC именно эту строку и
                    // отправляет её verbatim, поэтому пересборка в другом месте
                    // ломала бы подпись, а расхождение схемы уехало бы в УК
                    // молча. Reopen-контекст, bump срочности и опциональный
                    // metric-блок считает сам хелпер.
                    const eventBody = this._buildAlertEventBody(
                        alertData, building, idempotencyKey, rule, {}
                    );

                    // ON CONFLICT DO NOTHING — idempotent enqueue. A null
                    // return here means a previous enqueue with the same
                    // event_id is already in flight; that's success.
                    // [A-03] Путь нового намерения ставит событие в очередь в
                    // своей транзакции выше — сюда доходят только переиспользование
                    // 'pending'-намерения и победитель гонки.
                    if (!alreadyEnqueued) {
                        await UkOutbox.enqueue({ event_id: idempotencyKey, payload_body: eventBody });
                    }

                    // Log enqueue (the actual send + UK response is logged
                    // by ukOutboxService when the drain worker picks it up).
                    await webhookVerifier.logEvent({
                        direction: 'to_uk',
                        entity_type: 'alert',
                        entity_id: String(alertData.alert_id),
                        action: enqueueAction,
                        payload: { alert_id: alertData.alert_id, building_id: building.building_id, event_id: idempotencyKey },
                        status: 'pending'
                    }).catch(logErr => logger.warn(
                        `sendAlertToUK: integration_log write failed for alert ${alertData.alert_id} ` +
                        `building ${building.building_id}: ${logErr.message}`
                    ));

                    logger.info(`sendAlertToUK: enqueued event_id=${idempotencyKey} for alert ${alertData.alert_id}, building ${building.building_id}`);
                } catch (buildingError) {
                    logger.error(`sendAlertToUK: failed for building ${building.building_id}: ${buildingError.message}`);

                    await webhookVerifier.logEvent({
                        direction: 'to_uk',
                        entity_type: 'alert',
                        entity_id: String(alertData.alert_id),
                        action: enqueueAction,
                        payload: { alert_id: alertData.alert_id, building_id: building.building_id },
                        status: 'error',
                        error_message: buildingError.message
                    }).catch(logErr => logger.warn(
                        `sendAlertToUK: integration_log write failed for alert ${alertData.alert_id} ` +
                        `building ${building.building_id}: ${logErr.message}`
                    ));
                }
            }
        } catch (error) {
            logger.error(`sendAlertToUK error: ${error.message}`);
        }
    }
}

const singleton = new UKAlertForwarder();

// [AUD-034] Phase 4.4 UK-failure recording, общий для обоих листенеров ниже:
// падение доставки дописывается в infrastructure_alerts.data
// .notification_failures. Тела двух catch-блоков были байт-идентичны и уже
// начали бы расходиться при первой правке. Сам никогда не бросает —
// self-handles and logs (вызывающие остаются fire-and-forget).
async function recordForwardingFailure(alertId, ukError) {
    logger.error(`Alert ${alertId} UK forwarding failed: ${ukError.message}`);
    try {
        const db = require('../../config/database');
        await db.query(
            `UPDATE infrastructure_alerts
             SET data = jsonb_set(
                 COALESCE(data::jsonb, '{}'::jsonb),
                 '{notification_failures}',
                 COALESCE(data::jsonb -> 'notification_failures', '[]'::jsonb)
                     || $1::jsonb,
                 true
             )
             WHERE alert_id = $2`,
            [JSON.stringify([{
                channel: 'uk_integration',
                error: ukError.message,
                at: new Date().toISOString(),
            }]), alertId]
        );
    } catch (dbErr) {
        logger.error(
            `Failed to record UK forwarding failure for alert ${alertId}: ${dbErr.message}`
        );
    }
}

// Phase 7: subscribe to `alert.created` so alertService can publish alerts
// without a direct require. The listener never throws — it self-handles
// and logs.
// [N-58] Both listeners write the UK outbox — tracked, so shutdown waits for
// them before the pool closes.
function trackListener(event, handler) {
    alertEvents.on(event, (payload) => {
        trackInflight(handler(payload)
            .catch((err) => logger.error(`alertForwarder ${event} handler: ${err.message}`)));
    });
}

trackListener(alertEvents.EVENTS.ALERT_CREATED, async ({ alertData, alertId }) => {
    try {
        if (!(await configProxy.isEnabled())) return;
        await singleton.sendAlertToUK({ ...alertData, alert_id: alertId });
    } catch (ukError) {
        await recordForwardingFailure(alertId, ukError);
    }
});

// [hotfix 2026-05-24] ALERT_ENGINEER_REQUIRED sender — when the
// verification worker hits a chain's max_reopens_per_24h ceiling
// (alertVerificationService.js:256), it emits this event. Without
// this listener the local alert flips to status='engineer_required'
// but UK never sees a ticket — engineering dispatch falls silent.
// Reuses sendAlertToUK with the engineerRequired option flag so
// the canonical body / HMAC / outbox / drain path are all identical
// to alert.created (only event_type + a few fields differ per
// Sprint 10 spec §2.4).
trackListener(alertEvents.EVENTS.ALERT_ENGINEER_REQUIRED, async ({ alertData, alertId, verificationId }) => {
    try {
        if (!alertData) {
            logger.warn(`ALERT_ENGINEER_REQUIRED for alert ${alertId}: missing alertData — skipped`);
            return;
        }
        if (!(await configProxy.isEnabled())) return;
        // verificationId is REQUIRED for the deterministic event_id. Enqueue is
        // ALWAYS attempted (even with UK_USE_WEBHOOK_SENDER off) — the outbox is
        // the durable buffer. A false return = not delivered → record failure.
        const delivered = await singleton.sendAlertToUK(
            { ...alertData, alert_id: alertId },
            { engineerRequired: true, verificationId }
        );
        if (delivered === false) {
            // Not delivered → DON'T ack. The engineer sweep
            // (alertVerificationService) re-emits this event on its rotation
            // until a delivery succeeds — that's the at-least-once guarantee.
            logger.warn(`Alert ${alertId} engineer escalation not delivered (no target / dead outbox) — sweep will retry`);
        } else if (verificationId != null) {
            // [AUD-001 PR-C] Durable ack — stamp uk_notified_at so the sweep
            // stops re-emitting this escalation. Idempotent (uk_notified_at IS
            // NULL guard); best-effort so an ack hiccup only causes one extra
            // sweep emit, never a lost escalation.
            const AlertVerification = require('../../models/AlertVerification');
            await AlertVerification.markUkNotified(verificationId).catch((ackErr) =>
                logger.warn(`engineer escalation ack failed for verification ${verificationId}: ${ackErr.message}`));
        }
    } catch (ukError) {
        // [AUD-034] общий recordForwardingFailure — см. определение выше
        await recordForwardingFailure(alertId, ukError);
    }
});

module.exports = singleton;
module.exports.UKAlertForwarder = UKAlertForwarder;
