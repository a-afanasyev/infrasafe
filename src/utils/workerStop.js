'use strict';

/**
 * [N-22] Дождаться окончания идущего тика фонового воркера — с пределом.
 *
 * `stop()` у воркеров снимал таймеры и сразу возвращался, а gracefulShutdown
 * следом закрывал Redis и пул. Тик, пойманный SIGTERM посреди работы, падал на
 * закрытом пуле: у outbox это `markSent` после успешной отправки в УК, и после
 * рестарта событие уходило в УК повторно.
 *
 * Предел обязателен: между SIGTERM и SIGKILL у контейнера 10 с, у
 * gracefulShutdown — свой forceExit через 10 с, и воркеры останавливаются
 * параллельно. Не дождались — пишем об этом и идём дальше: зависший тик не
 * должен превращать штатную остановку в SIGKILL.
 */

const logger = require('./logger');

const STOP_WAIT_MS = 5000;
const POLL_MS = 25;

// [N-58] Работа, которую запускают слушатели событий (переоткрытие в
// alertVerificationService, проверки alertService), идёт мимо `_running`
// любого воркера. Набор общий, а не по воркеру: цепочки пересекают сервисы
// (тик верификатора → VERIFY_* → проверка alertService → ALERT_REOPENED →
// переоткрытие), а следующее звено регистрируется синхронно, пока предыдущее
// ещё не завершилось, — набор не пустеет посреди цепочки.
const inflight = new Set();

/**
 * Зарегистрировать фоновую работу, которую остановка должна дождаться.
 * Ошибки обрабатывает вызывающий: сюда передаётся цепочка с собственным catch.
 * @param {Promise} promise
 * @returns {Promise}
 */
function trackInflight(promise) {
    inflight.add(promise);
    const done = () => inflight.delete(promise);
    promise.then(done, done);
    return promise;
}

/**
 * @param {{ _running: boolean }} worker — воркер с флагом идущего тика
 * @param {string} name — имя для лога
 * @param {number} [timeoutMs=STOP_WAIT_MS]
 * @returns {Promise<boolean>} true — тик и фоновая работа закончились (или их не было)
 */
async function waitForIdle(worker, name, timeoutMs = STOP_WAIT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (worker._running || inflight.size > 0) {
        if (Date.now() >= deadline) {
            logger.warn(`${name}: остановка не дождалась идущего тика или фоновой работы за ${timeoutMs} мс`);
            return false;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return true;
}

module.exports = { waitForIdle, trackInflight, STOP_WAIT_MS };
