-- Migration 048 — время приёма сэмпла и расхождение часов контроллера (Q-07, Q-06)
--
-- Что было не так
-- ---------------
-- Q-07: у сэмпла было одно время — метка УСТРОЙСТВА (`metrics.timestamp`), а
-- шлюзы алертов сравнивают её с серверным NOW(). Приём пускает метки от −24 ч
-- до +5 мин, поэтому контроллер с часами, отставшими на 10–15 минут,
-- принимался, но ни один его сэмпл не попадал в окна алертов — и об этом не
-- сообщало ничто. Отличить такой контроллер от досылки истории (был офлайн,
-- шлёт буфер) без времени ПРИЁМА нельзя.
--
-- Q-06: триггер `trig_update_heartbeat` на каждый INSERT писал в
-- `controllers.last_heartbeat` метку устройства — досылка истории отматывала
-- «последний признак жизни» назад, — а сервис следом вторым UPDATE безусловно
-- ставил `online`, затирая `maintenance` оператора.
--
-- Что делает миграция
-- -------------------
--   * metrics.received_at — время приёма по часам сервера. DEFAULT now() —
--     стабильная, не volatile функция, поэтому ADD COLUMN не переписывает
--     таблицу (PostgreSQL ≥ 11): существующие строки получают момент миграции.
--     Для них это «принято не позже», то есть сэмпл выглядит доставленным с
--     опозданием и проверок алертов уже не запустит — безопасная сторона;
--   * controllers.clock_skew_seconds / clock_skew_observed_at — оценка ухода
--     часов контроллера (received_at − timestamp, наименьшее по модулю за окно, см.
--     src/config/telemetryContract.js) и момент, когда она получена. NULL —
--     сэмплов ещё не было;
--   * снимает триггер и функцию heartbeat: last_heartbeat, переход
--     offline → online и оценку часов теперь пишет ОДИН условный UPDATE в
--     Controller.recordTelemetry — время сервера, а не устройства.
--
-- Тип изменения: столбцы — expand-only (nullable или с DEFAULT; образ отката
-- их не замечает). Снятие триггера — contract: образ отката перестанет двигать
-- last_heartbeat. Допустимо: на прежнем образе его читают только экраны
-- (админка, карточка дома), решений по нему старый код не принимает —
-- планировщик статусов старого образа смотрит в metrics.
--
-- Идемпотентна: IF NOT EXISTS / IF EXISTS везде. Своего BEGIN/COMMIT нет —
-- транзакцию даёт раннер (Q-31: psql --single-transaction), поэтому SET LOCAL
-- ниже действует до конца миграции и сбрасывается сам.
--
-- lock_timeout: ALTER TABLE и DROP TRIGGER берут ACCESS EXCLUSIVE на metrics и
-- controllers. Встав в очередь за долгой транзакцией, такая блокировка
-- остановила бы весь приём телеметрии (за ней выстраиваются и INSERT'ы).
-- Отказ по таймауту безопаснее: раннер падает ДО переключения приложения,
-- выкатку повторяют.

SET LOCAL lock_timeout = '5s';

ALTER TABLE metrics
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON COLUMN metrics.received_at IS
    'Миграция 048 (Q-07): время приёма сэмпла по часам сервера. timestamp — метка устройства; разность — задержка доставки плюс уход часов.';

ALTER TABLE controllers
    ADD COLUMN IF NOT EXISTS clock_skew_seconds INTEGER,
    ADD COLUMN IF NOT EXISTS clock_skew_observed_at TIMESTAMPTZ;

COMMENT ON COLUMN controllers.clock_skew_seconds IS
    'Миграция 048 (Q-07): оценка ухода часов, с — наименьшее по модулю (received_at − timestamp) по сэмплам за окно. > 0 — часы отстают. Вне допуска ±120 с — запись в лог и гейдж infrasafe_controllers_clock_skewed.';

DROP TRIGGER IF EXISTS trig_update_heartbeat ON metrics;
DROP FUNCTION IF EXISTS update_controller_heartbeat();
