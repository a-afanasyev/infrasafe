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
 * Тот же отказ — если прямо сейчас применяется другое событие той же сущности [U-18].
 */

const IntegrationLog = require('../../models/IntegrationLog');

const EVENT_IN_PROGRESS = 'EVENT_IN_PROGRESS';

/**
 * @param {Object} data - Поля строки журнала (event_id, direction, entity_*, action, payload).
 * @returns {Promise<Object|null>} Строка для обработки; null — событие уже обработано.
 * @throws {Error} code EVENT_IN_PROGRESS — событие сейчас обрабатывается.
 */
async function claimInboundEvent(data) {
    const logEntry = await claimRow(data);
    if (logEntry) await ensureEntityFree(logEntry);
    return logEntry;
}

function inProgressError(message) {
    return Object.assign(new Error(message), { code: EVENT_IN_PROGRESS });
}

async function claimRow(data) {
    try {
        return await IntegrationLog.create({ ...data, status: 'pending' });
    } catch (error) {
        if (error.code !== '23505') throw error;
    }

    const reclaimed = await IntegrationLog.reclaimByEventId(data.event_id);
    if (reclaimed) return reclaimed;

    const current = await IntegrationLog.findByEventId(data.event_id);
    if (current && current.status === 'success') return null;

    throw inProgressError('Event is being processed');
}

/**
 * [U-18] Одно событие на сущность за раз: УК может слать их параллельно.
 * Замок — сама строка `pending`: она записана ДО этой проверки, поэтому из двух
 * одновременных событий хотя бы одно увидит другое, в том числе из соседней
 * реплики. Уступившее помечается `error` — повтор УК возьмёт его сразу. Ждать на
 * блокировке БД нельзя: ожидающие заняли бы пул, нужный тому, кто её держит.
 */
async function ensureEntityFree(logEntry) {
    let reason = null;
    try {
        const busy = await IntegrationLog.hasOtherPendingFromUK(logEntry.entity_type, logEntry.entity_id, logEntry.id);
        if (!busy) return;
        reason = inProgressError('Another event of the same entity is being processed');
    } catch (error) {
        reason = error;
    }
    await IntegrationLog.updateStatus(logEntry.id, 'error', reason.message);
    throw reason;
}

// Метка дальше этого запаса в будущем — сбой часов, а не порядок событий:
// иначе одно такое событие запирало бы сущность для всех следующих.
const MAX_FUTURE_MS = 5 * 60 * 1000;

/**
 * Время создания события на стороне УК; null — нет или не разобрать.
 * @returns {{ms:number, exact:boolean}|null} exact — указаны доли секунды.
 */
function eventTime(payload) {
    const raw = payload?.timestamp;
    const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
    if (Number.isNaN(ms) || ms > Date.now() + MAX_FUTURE_MS) return null;
    return { ms, exact: /\.\d/.test(raw) };
}

// УК переходит с секунд на миллисекунды, и приходят оба формата. Внутри одной
// секунды они несравнимы: «…30Z» может быть и позже, чем «…30.123Z».
function isNewer(a, b) {
    if (a.exact && b.exact) return a.ms > b.ms;
    return Math.floor(a.ms / 1000) > Math.floor(b.ms / 1000);
}

/**
 * [U-18] Самое свежее по времени события из уже применённых для той же сущности.
 * УК повторяет доставку до 30 минут, поэтому порядок прихода — не порядок событий.
 *
 * @param {Object} logEntry - Строка захваченного события.
 * @param {string[]} [actions] - Какие события учитывать (по умолчанию все).
 * @returns {Promise<{time:Object, payload:Object}|null>}
 */
async function latestOtherEvent(logEntry, actions = null) {
    const rows = await IntegrationLog.findRecentFromUK(logEntry.entity_type, logEntry.entity_id, logEntry.id);
    return rows
        .filter((row) => !actions || actions.includes(row.action))
        .map((row) => ({ time: eventTime(row.payload), payload: row.payload }))
        .filter(({ time }) => time !== null)
        .reduce((latest, item) => (latest && !isNewer(item.time, latest.time) ? latest : item), null);
}

/** [U-18] Запоздало ли событие. Без разборчивого времени — применяем как раньше. */
async function isStaleEvent(logEntry, payload, actions = null) {
    const time = eventTime(payload);
    if (!time) return false;
    const latest = await latestOtherEvent(logEntry, actions);
    return latest !== null && isNewer(latest.time, time);
}

module.exports = { claimInboundEvent, latestOtherEvent, isStaleEvent, EVENT_IN_PROGRESS };
