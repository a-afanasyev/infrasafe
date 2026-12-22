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

// Метка дальше этого запаса в будущем — сбой часов, а не порядок событий:
// иначе одно такое событие запирало бы сущность для всех следующих.
const MAX_FUTURE_MS = 5 * 60 * 1000;

/** Время создания события на стороне УК, мс; NaN — нет или не разобрать. */
function eventTime(payload) {
    const time = typeof payload?.timestamp === 'string' ? Date.parse(payload.timestamp) : NaN;
    return time > Date.now() + MAX_FUTURE_MS ? NaN : time;
}

/**
 * [U-18] Самое свежее по времени события из уже принятых для той же сущности.
 * УК повторяет доставку до 30 минут, поэтому порядок прихода — не порядок событий.
 *
 * ponytail: проверка и запись — не одна транзакция. Два события одной сущности,
 * пришедшие в одну миллисекунду, могут разойтись; если УК начнёт слать их
 * параллельно — advisory-лок на сущность.
 *
 * @param {Object} logEntry - Строка захваченного события.
 * @param {string[]} [actions] - Какие события учитывать (по умолчанию все).
 * @returns {Promise<{time:number, payload:Object}|null>}
 */
async function latestOtherEvent(logEntry, actions = null) {
    const rows = await IntegrationLog.findRecentFromUK(logEntry.entity_type, logEntry.entity_id, logEntry.id);
    return rows
        .filter((row) => !actions || actions.includes(row.action))
        .map((row) => ({ time: eventTime(row.payload), payload: row.payload }))
        .filter(({ time }) => !Number.isNaN(time))
        .reduce((latest, item) => (latest && latest.time >= item.time ? latest : item), null);
}

/** [U-18] Запоздало ли событие. Без разборчивого времени — применяем как раньше. */
async function isStaleEvent(logEntry, payload, actions = null) {
    const time = eventTime(payload);
    if (Number.isNaN(time)) return false;
    const latest = await latestOtherEvent(logEntry, actions);
    return latest !== null && latest.time > time;
}

module.exports = { claimInboundEvent, latestOtherEvent, isStaleEvent, EVENT_IN_PROGRESS };
