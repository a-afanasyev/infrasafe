'use strict';

/**
 * [U-03] Захват входящего события УК — общий для зданий и заявок.
 *
 * Строка `integration_log` вставляется ДО обработки: UNIQUE по event_id не даёт
 * двум доставкам обработать одно событие. Если строка уже есть, исход зависит
 * от её статуса:
 *   error, либо pending старше 10 минут (процесс упал посреди обработки) —
 *     повторный захват, ровно одним вызывающим;
 *   свежий pending — отказ с кодом EVENT_IN_PROGRESS (→ 503 + Retry-After):
 *     ответ «успех» заставил бы УК забыть событие, хотя оно может не
 *     обработаться;
 *   иначе — обработано раньше, возвращается null.
 */

const IntegrationLog = require('../../models/IntegrationLog');

const EVENT_IN_PROGRESS = 'EVENT_IN_PROGRESS';

/**
 * @param {Object} data - Поля строки журнала (event_id, direction, entity_*, action, payload).
 * @returns {Promise<Object|null>} Строка для обработки; null — событие уже обработано.
 * @throws {Error} code EVENT_IN_PROGRESS — событие сейчас обрабатывается.
 */
async function claimInboundEvent(data) {
    try {
        return await IntegrationLog.create({ ...data, status: 'pending' });
    } catch (error) {
        if (error.code !== '23505') throw error;
    }

    const reclaimed = await IntegrationLog.reclaimByEventId(data.event_id);
    if (reclaimed) return reclaimed;

    const current = await IntegrationLog.findByEventId(data.event_id);
    if (current && current.status === 'success') return null;

    const busy = new Error('Event is being processed');
    busy.code = EVENT_IN_PROGRESS;
    throw busy;
}

module.exports = { claimInboundEvent, EVENT_IN_PROGRESS };
