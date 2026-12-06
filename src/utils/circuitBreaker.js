/**
 * Circuit breaker для внешних зависимостей (analyticsService, alertService, authService).
 *
 * [A-25] Отсюда удалены четыре API без единого потребителя в проде:
 * `isAvailable`, `setFailureThreshold`, `setResetTimeout` и фабричный
 * `createExternalServiceBreaker`. Тесты на них были, потребителей — нет, и
 * покрытие держало их живыми на вид. Если такой метод снова понадобится, он
 * должен появляться ВМЕСТЕ с вызовом: правка порога на лету у breaker'а,
 * который никто не настраивает, — это не расширяемость, а вторая копия
 * конфигурации.
 */

const logger = require('./logger');

// [N-52] Код ошибки отказа открытого circuit (503, стоит повторить).
const CIRCUIT_OPEN = 'CIRCUIT_OPEN';
// [AR-2] metrics — «листовой» модуль (prom-client + db + logger), поэтому
// требовать его отсюда безопасно: цикла не возникает.
const metrics = require('../observability/metrics');

class CircuitBreaker {
    constructor(options = {}) {
        this.failureThreshold = options.failureThreshold || 5;
        this.resetTimeout = options.resetTimeout || 60000; // 1 минута
        this.monitoringInterval = options.monitoringInterval || 10000; // 10 секунд
        this.state = 'CLOSED'; // CLOSED, OPEN, HALF_OPEN
        this.failureCount = 0;
        this.successCount = 0;
        this.lastFailureTime = null;
        this.nextAttempt = Date.now();
        this.name = options.name || 'Circuit Breaker';

        // [AR-1] Предикат «эта ошибка — отказ зависимости?». По умолчанию отказом
        // считается ЛЮБОЕ исключение — это намеренно fail-safe: незнакомая ошибка
        // должна открывать circuit, а не игнорироваться. Владелец breaker'а может
        // ИСКЛЮЧИТЬ заведомо доменные ошибки (например «алерт не найден»), которые
        // прилетают уже ПОСЛЕ успешного запроса и ничего не говорят о здоровье БД.
        // Обратный подход (allowlist инфраструктурных кодов) опаснее: любой не
        // перечисленный режим отказа перестал бы открывать circuit.
        this.isFailure = typeof options.isFailure === 'function'
            ? options.isFailure
            : () => true;

        // [AR-5] Потолок одновременных проб в HALF_OPEN. 3 — потому что ровно
        // столько успехов требует onSuccess для закрытия цепи: больший
        // параллелизм не ускоряет восстановление, а лишь нагружает
        // восстанавливающийся сервис.
        this.halfOpenMaxProbes = options.halfOpenMaxProbes || 3;
        this._halfOpenInFlight = 0;

        // Статистика
        this.stats = {
            totalRequests: 0,
            successfulRequests: 0,
            failedRequests: 0,
            circuitOpened: 0,
            circuitClosed: 0,
            lastStateChange: Date.now()
        };

        // Запускаем мониторинг
        this.startMonitoring();
    }

    async execute(operation, fallback = null) {
        this.stats.totalRequests++;

        if (this.state === 'OPEN') {
            if (Date.now() < this.nextAttempt) {
                logger.warn(`${this.name}: Circuit is OPEN, using fallback`);
                return this._rejectWithFallback(fallback);
            } else {
                // Переходим в полуоткрытое состояние
                this.state = 'HALF_OPEN';
                this.successCount = 0;
                metrics.setCircuitBreakerState(this.name, this.state);   // [AR-2]
                logger.info(`${this.name}: Переход в состояние HALF_OPEN`);
            }
        }

        // [AR-5] В HALF_OPEN сервис щупают, а не нагружают: одновременных проб
        // не больше halfOpenMaxProbes (по умолчанию 3 — столько успехов нужно
        // onSuccess для закрытия). Раньше все вызовы, скопившиеся за
        // resetTimeout, шли залпом по только что упавшему бэкенду. Лишние
        // вызовы обслуживаются как при OPEN — fallback или отказ.
        const isProbe = this.state === 'HALF_OPEN';
        if (isProbe) {
            if (this._halfOpenInFlight >= this.halfOpenMaxProbes) {
                logger.warn(`${this.name}: HALF_OPEN пробы заняты (${this._halfOpenInFlight}), using fallback`);
                return this._rejectWithFallback(fallback);
            }
            this._halfOpenInFlight++;
        }

        try {
            const startTime = Date.now();
            const result = await operation();
            const duration = Date.now() - startTime;

            this.onSuccess(duration);
            return result;
        } catch (error) {
            // [AR-1] Доменная ошибка нейтральна для circuit: не инкрементит счётчик
            // отказов, но и НЕ сбрасывает уже накопленные — иначе редкие промахи
            // маскировали бы настоящую деградацию БД. Fallback не применяется:
            // вызывающий ждёт именно эту ошибку (404), а не подменённый ответ.
            if (!this._countsAsFailure(error)) {
                throw error;
            }

            this.onFailure(error);

            // Если есть fallback и circuit открыт, используем его
            if ((this.state === 'OPEN' || this.state === 'HALF_OPEN') && fallback && typeof fallback === 'function') {
                try {
                    logger.info(`${this.name}: Using fallback after failure`);
                    return await fallback();
                } catch (fallbackError) {
                    logger.error(`${this.name}: Fallback failed:`, fallbackError.message);
                }
            }

            throw error;
        } finally {
            // [AR-5] Слот пробы освобождается всегда — и на успехе, и на отказе
            if (isProbe) {
                this._halfOpenInFlight--;
            }
        }
    }

    // [AR-5] Обслуживание вызова, который не идёт по зависимости (OPEN либо
    // занятые пробы HALF_OPEN): fallback, если он есть, иначе отказ.
    async _rejectWithFallback(fallback) {
        if (fallback && typeof fallback === 'function') {
            try {
                return await fallback();
            } catch (fallbackError) {
                logger.error(`${this.name}: Fallback failed:`, fallbackError.message);
                throw this._openError(fallbackError);
            }
        }
        throw this._openError();
    }

    // [N-52] Отказ открытого circuit — временное, стоящее повтора состояние, а
    // не поломка. Голый Error уходил клиенту как 500 «Внутренняя ошибка»; код
    // и статус здесь, а не в контроллерах — чтобы все охраняемые пути отвечали
    // одинаково. `expose`: текст безопасен и полезен клиенту, в отличие от
    // обычной 5xx. `retryAfterSeconds` — до следующей пробы, не меньше 1.
    _openError(cause) {
        const error = new Error('Сервис временно недоступен', cause ? { cause } : undefined);
        error.code = CIRCUIT_OPEN;
        error.statusCode = 503;
        error.expose = true;
        error.retryAfterSeconds = Math.max(1, Math.ceil((this.nextAttempt - Date.now()) / 1000));
        return error;
    }

    // [AR-1] Отдельный метод, чтобы падение самого предиката не проглатывало
    // отказ: если классификатор бросил — считаем ошибку отказом (fail-safe).
    _countsAsFailure(error) {
        try {
            return this.isFailure(error) !== false;
        } catch (predicateError) {
            logger.warn(`${this.name}: isFailure predicate threw, treating as failure: ${predicateError.message}`);
            return true;
        }
    }

    onSuccess(duration) {
        this.failureCount = 0;
        this.successCount++;
        this.stats.successfulRequests++;

        if (this.state === 'HALF_OPEN') {
            // В полуоткрытом состоянии требуется несколько успешных запросов
            if (this.successCount >= 3) {
                this.state = 'CLOSED';
                this.stats.circuitClosed++;
                this.stats.lastStateChange = Date.now();
                metrics.setCircuitBreakerState(this.name, this.state);   // [AR-2]
                logger.info(`${this.name}: Circuit CLOSED после ${this.successCount} успешных запросов`);
            }
        } else if (this.state === 'OPEN') {
            // Если был открыт, сразу закрываем при успешном запросе
            this.state = 'CLOSED';
            this.stats.circuitClosed++;
            this.stats.lastStateChange = Date.now();
            metrics.setCircuitBreakerState(this.name, this.state);   // [AR-2]
            logger.info(`${this.name}: Circuit CLOSED после успешного запроса`);
        }

        logger.debug(`${this.name}: Успешный запрос за ${duration}ms, state: ${this.state}`);
    }

    onFailure(error) {
        this.failureCount++;
        this.stats.failedRequests++;
        this.lastFailureTime = Date.now();

        logger.warn(`${this.name}: Failure #${this.failureCount}: ${error.message}`);

        if (this.state === 'HALF_OPEN') {
            // В полуоткрытом состоянии любая ошибка открывает circuit
            this.openCircuit();
        } else if (this.state === 'CLOSED' && this.failureCount >= this.failureThreshold) {
            this.openCircuit();
        }
    }

    openCircuit() {
        this.state = 'OPEN';
        this.nextAttempt = Date.now() + this.resetTimeout;
        this.stats.circuitOpened++;
        this.stats.lastStateChange = Date.now();

        // [AR-2] Открытие предохранителя перестаёт быть событием, видимым
        // только в логах. Именно на этот вопрос («срабатывал ли он вообще?»)
        // не удалось ответить при разборе AR-1.
        metrics.incCircuitBreakerOpened(this.name);
        metrics.setCircuitBreakerState(this.name, this.state);

        logger.error(`${this.name}: Circuit OPENED после ${this.failureCount} неудач. Следующая попытка через ${this.resetTimeout}ms`);
    }

    // Принудительный сброс circuit breaker
    reset() {
        this.state = 'CLOSED';
        this.failureCount = 0;
        this.successCount = 0;
        this.lastFailureTime = null;
        this.nextAttempt = Date.now();
        this.stats.lastStateChange = Date.now();

        logger.info(`${this.name}: Принудительный сброс состояния`);
    }

    // Получение текущего состояния
    getState() {
        return {
            state: this.state,
            failureCount: this.failureCount,
            successCount: this.successCount,
            lastFailureTime: this.lastFailureTime,
            nextAttempt: this.nextAttempt,
            timeUntilRetry: Math.max(0, this.nextAttempt - Date.now()),
            stats: { ...this.stats }
        };
    }

    // Мониторинг состояния
    startMonitoring() {
        this.monitoringTimer = setInterval(() => {
            const state = this.getState();

            // Логируем состояние только при изменениях или проблемах
            if (state.state !== 'CLOSED' || state.failureCount > 0) {
                logger.info(`${this.name} status:`, {
                    state: state.state,
                    failures: state.failureCount,
                    successes: state.successCount,
                    timeUntilRetry: state.timeUntilRetry,
                    totalRequests: state.stats.totalRequests,
                    successRate: state.stats.totalRequests > 0 ?
                        (state.stats.successfulRequests / state.stats.totalRequests * 100).toFixed(2) + '%' : '0%'
                });
            }
        }, this.monitoringInterval);
        this.monitoringTimer.unref();
    }

    // Остановка мониторинга и очистка таймера
    destroy() {
        if (this.monitoringTimer) {
            clearInterval(this.monitoringTimer);
            this.monitoringTimer = null;
        }
    }
}

// Фабрика для создания circuit breaker с предустановленными настройками
class CircuitBreakerFactory {
    // [AR-19] `options` — как и у createDatabaseBreaker: позволяет объявить
    // isFailure, не переписывая пресет порогов.
    static createAnalyticsBreaker(name = 'Analytics', options = {}) {
        return new CircuitBreaker({
            name: name,
            failureThreshold: 3,
            resetTimeout: 30000, // 30 секунд
            monitoringInterval: 15000, // 15 секунд
            ...options
        });
    }

    // [AR-1] `options` позволяет владельцу объявить isFailure (какие ошибки не
    // являются отказом БД), не переписывая пресет порогов.
    static createDatabaseBreaker(name = 'Database', options = {}) {
        return new CircuitBreaker({
            name: name,
            failureThreshold: 5,
            resetTimeout: 60000, // 1 минута
            monitoringInterval: 20000, // 20 секунд
            ...options
        });
    }
}

module.exports = {
    CircuitBreaker,
    CircuitBreakerFactory,
    CIRCUIT_OPEN
};