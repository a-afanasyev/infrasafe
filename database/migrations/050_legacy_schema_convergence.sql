-- Migration 050 — сведение базы из старого снимка к канонической схеме (R-26)
--
-- Что было не так
-- ---------------
-- База, поднятая из снимка до #364 (прежний database.sql), несёт объекты,
-- которых нет у канонического bootstrap (database/init + migrate up), и
-- отпечаток (scripts/schema-fingerprint.sh) с эталоном не сходится. Главное:
-- `logs` там СЕКЦИОНИРОВАНА по timestamp, и две её секции покрывают только
-- 2025-11-01…2026-01-01. Любая вставка за пределами окна падает, а в logs
-- пишут refresh_transformer_analytics() (админское обновление аналитики,
-- analyticsService) и archive_daily_analytics() — на такой базе обе падают.
--
-- Что делает миграция (каждый шаг — по проверке каталога)
-- -------------------------------------------------------
--   * logs (только если relkind = 'p'): строки переносятся в обычную таблицу
--     канонической формы (PK log_id, log_level varchar(10) NOT NULL,
--     timestamp DEFAULT now(), details jsonb — у старых строк NULL);
--     секционированная таблица с секциями удаляется, последовательность,
--     владелец, права рантайма и индексы — как в каноне;
--   * DROP VIEW active_controllers — код его не читает;
--   * лишние индексы (buildings: GIN по адресу; cold_water_sources и
--     heat_sources: status/source_type) — DROP; два индекса buildings без
--     условия `IS NOT NULL` пересоздаются партиальными, как в init;
--   * users: password удаляется, только если пуст у всех строк; active
--     удаляется — авторитетный столбец is_active (src/models/User.js), число
--     и user_id расходящихся строк выводятся NOTICE; email/password_hash — NOT NULL,
--     только если NULL'ов нет. На непустом password или NULL'е миграция
--     ПАДАЕТ с текстом, а не пропускает шаг молча;
--   * lines.length_km / voltage_kv — снять DEFAULT 0 (в каноне его нет);
--   * FK infrastructure_alerts.acknowledged_by/resolved_by — канонические
--     имена *_fkey;
--   * расширение fuzzystrmatch (осталось от удалённого postgis_tiger_geocoder,
--     код его не вызывает) — DROP без CASCADE; если что-то от него зависит
--     или роль миграций им не владеет, остаётся, о чём пишется NOTICE.
--
-- На канонической базе — строгий no-op: ни одна проверка не срабатывает.
-- Идемпотентна. Своего BEGIN/COMMIT нет — транзакцию даёт раннер (Q-31),
-- поэтому SET LOCAL действует до конца миграции.
--
-- lock_timeout: перенос logs и DDL на users/buildings/lines берут ACCESS
-- EXCLUSIVE. Таблицы крошечные, держится блокировка доли секунды, но встав в
-- очередь за долгой транзакцией, она остановила бы за собой всех. Отказ по
-- таймауту безопаснее: раннер падает до переключения приложения.

SET LOCAL lock_timeout = '5s';

-- ---------------------------------------------------------------- logs
DO $r26_logs$
DECLARE
    old_owner name;
    bad bigint;
BEGIN
    IF (SELECT relkind FROM pg_class WHERE oid = to_regclass('public.logs')) IS DISTINCT FROM 'p' THEN
        RETURN;
    END IF;

    -- Копия под ACCESS SHARE пропустила бы строки, закоммиченные между INSERT …
    -- SELECT и DROP: блокировка берётся до подсчёта и копирования.
    LOCK TABLE public.logs IN ACCESS EXCLUSIVE MODE;

    SELECT count(*) INTO bad FROM public.logs WHERE log_level IS NULL OR length(log_level) > 10;
    IF bad > 0 THEN
        RAISE EXCEPTION '050: в logs % строк(и) с log_level NULL или длиннее 10 символов — канонический столбец varchar(10) NOT NULL', bad
            USING HINT = 'Исправьте эти строки (SELECT * FROM logs WHERE log_level IS NULL OR length(log_level) > 10) и повторите выкатку.';
    END IF;

    SELECT pg_get_userbyid(relowner) INTO old_owner FROM pg_class WHERE oid = 'public.logs'::regclass;

    -- Иначе DROP TABLE унёс бы и последовательность.
    ALTER SEQUENCE public.logs_log_id_seq OWNED BY NONE;

    CREATE TABLE public.logs_r26 (
        log_id bigint NOT NULL DEFAULT nextval('public.logs_log_id_seq'::regclass),
        "timestamp" timestamptz DEFAULT now(),
        log_level varchar(10) NOT NULL,
        message text NOT NULL,
        details jsonb
    );
    INSERT INTO public.logs_r26 (log_id, "timestamp", log_level, message)
        SELECT log_id, "timestamp", log_level, message FROM public.logs;
    PERFORM setval('public.logs_log_id_seq', greatest((SELECT max(log_id) FROM public.logs_r26), 1));

    DROP TABLE public.logs;   -- вместе с секциями
    ALTER TABLE public.logs_r26 RENAME TO logs;
    ALTER TABLE public.logs ADD CONSTRAINT logs_pkey PRIMARY KEY (log_id);
    CREATE INDEX idx_logs_timestamp ON public.logs ("timestamp");
    CREATE INDEX idx_logs_level ON public.logs (log_level);
    EXECUTE format('ALTER TABLE public.logs OWNER TO %I', old_owner);
    ALTER SEQUENCE public.logs_log_id_seq OWNED BY public.logs.log_id;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infrasafe_runtime') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.logs TO infrasafe_runtime;
    END IF;
END
$r26_logs$;

-- ---------------------------------------------------------- view, indexes
DROP VIEW IF EXISTS public.active_controllers;

DROP INDEX IF EXISTS public.idx_buildings_address_gin;
DROP INDEX IF EXISTS public.idx_cold_water_sources_status;
DROP INDEX IF EXISTS public.idx_cold_water_sources_type;
DROP INDEX IF EXISTS public.idx_heat_sources_status;
DROP INDEX IF EXISTS public.idx_heat_sources_type;

DO $r26_partial$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.idx_buildings_cold_water_source')
                                            AND indpred IS NOT NULL) THEN
        DROP INDEX IF EXISTS public.idx_buildings_cold_water_source;
        CREATE INDEX idx_buildings_cold_water_source ON public.buildings (cold_water_source_id)
            WHERE cold_water_source_id IS NOT NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.idx_buildings_heat_source')
                                            AND indpred IS NOT NULL) THEN
        DROP INDEX IF EXISTS public.idx_buildings_heat_source;
        CREATE INDEX idx_buildings_heat_source ON public.buildings (heat_source_id)
            WHERE heat_source_id IS NOT NULL;
    END IF;
END
$r26_partial$;

-- ------------------------------------------------------------------ users
DO $r26_users$
DECLARE
    n bigint;
    ids text;
    col text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.users'::regclass
                                            AND attname = 'password' AND NOT attisdropped) THEN
        SELECT count(*) INTO n FROM public.users WHERE coalesce(password, '') <> '';
        IF n > 0 THEN
            RAISE EXCEPTION '050: users.password непуст у % строк(и) — столбец не удалён', n
                USING HINT = 'Код читает только password_hash. Убедитесь, что значения не нужны, очистите их (UPDATE users SET password = NULL) и повторите выкатку.';
        END IF;
        ALTER TABLE public.users DROP COLUMN password;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.users'::regclass
                                            AND attname = 'active' AND NOT attisdropped) THEN
        -- Только идентификаторы — чтобы расхождение не пропало бесследно.
        SELECT count(*), string_agg(user_id::text, ', ' ORDER BY user_id) INTO n, ids
          FROM public.users WHERE active IS DISTINCT FROM is_active;
        RAISE NOTICE '050: users.active удаляется; расходится с is_active у % строк(и) (user_id: %), авторитетен is_active, он не меняется',
            n, coalesce(ids, '—');
        ALTER TABLE public.users DROP COLUMN active;   -- вместе с idx_users_active по нему
    END IF;
    IF to_regclass('public.idx_users_active') IS NULL THEN
        CREATE INDEX idx_users_active ON public.users (is_active) WHERE is_active = true;
    END IF;

    FOREACH col IN ARRAY ARRAY['email', 'password_hash'] LOOP
        IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.users'::regclass
                                                AND attname = col AND NOT attnotnull) THEN
            EXECUTE format('SELECT count(*) FROM public.users WHERE %I IS NULL', col) INTO n;
            IF n > 0 THEN
                RAISE EXCEPTION '050: users.% равен NULL у % строк(и) — NOT NULL не установлен', col, n
                    USING HINT = format('Заполните или удалите эти строки (SELECT user_id, username FROM users WHERE %I IS NULL) и повторите выкатку.', col);
            END IF;
            EXECUTE format('ALTER TABLE public.users ALTER COLUMN %I SET NOT NULL', col);
        END IF;
    END LOOP;
END
$r26_users$;

-- ------------------------------------------------------------------ lines
DO $r26_lines$
DECLARE
    col text;
BEGIN
    FOREACH col IN ARRAY ARRAY['length_km', 'voltage_kv'] LOOP
        IF EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                    WHERE d.adrelid = 'public.lines'::regclass AND a.attname = col) THEN
            EXECUTE format('ALTER TABLE public.lines ALTER COLUMN %I DROP DEFAULT', col);
        END IF;
    END LOOP;
END
$r26_lines$;

-- ------------------------------------------------- infrastructure_alerts FK
DO $r26_fk$
DECLARE
    col text;
BEGIN
    FOREACH col IN ARRAY ARRAY['acknowledged_by', 'resolved_by'] LOOP
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.infrastructure_alerts'::regclass
                                                 AND conname = 'fk_infrastructure_alerts_' || col) THEN
            IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.infrastructure_alerts'::regclass
                                                     AND conname = 'infrastructure_alerts_' || col || '_fkey') THEN
                EXECUTE format('ALTER TABLE public.infrastructure_alerts DROP CONSTRAINT %I', 'fk_infrastructure_alerts_' || col);
            ELSE
                EXECUTE format('ALTER TABLE public.infrastructure_alerts RENAME CONSTRAINT %I TO %I',
                               'fk_infrastructure_alerts_' || col, 'infrastructure_alerts_' || col || '_fkey');
            END IF;
        END IF;
    END LOOP;
END
$r26_fk$;

-- -------------------------------------------------------------- extension
DO $r26_ext$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'fuzzystrmatch') THEN
        BEGIN
            DROP EXTENSION fuzzystrmatch;   -- RESTRICT: зависимое не трогаем
        EXCEPTION
            WHEN dependent_objects_still_exist THEN
                RAISE NOTICE '050: fuzzystrmatch оставлено — от него зависят: %', SQLERRM;
            WHEN insufficient_privilege THEN
                RAISE NOTICE '050: fuzzystrmatch оставлено — роль миграций не владеет расширением: %', SQLERRM;
        END;
    END IF;
END
$r26_ext$;
