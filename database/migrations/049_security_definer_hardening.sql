-- Migration 049 — SECURITY DEFINER функции: без PUBLIC EXECUTE, search_path с pg_temp (R-24)
--
-- Что было не так
-- ---------------
-- В канонической схеме две DEFINER-функции, обе исполняются от владельца:
--   * refresh_transformer_analytics() — DEFINER с 017 (init/09), но PUBLIC
--     EXECUTE по умолчанию у неё так и остался: вызвать её мог любой вошедший
--     в кластер, не только infrasafe_runtime;
--   * refresh_mv_transformer_load() — 020 уже снял PUBLIC.
-- У обеих search_path = `pg_catalog, public`, без pg_temp. Временная схема,
-- не названная в пути явно, просматривается ПЕРВОЙ при поиске отношений
-- (документация PostgreSQL, «Writing SECURITY DEFINER Functions Safely»):
-- неквалифицированное `mv_transformer_load_realtime` в теле разрешается сперва
-- во временных объектах вызывающего. Комментарий 017 («pg_temp опущен, чтобы
-- сузить поверхность») исходит из обратного; правильно — pg_temp последним.
--
-- Что делает миграция
-- -------------------
-- Для КАЖДОЙ DEFINER-функции схемы public (кроме объектов расширений) — а не
-- по списку имён, чтобы закрыть и то, чего в репозитории нет:
--   * REVOKE ALL … FROM PUBLIC;
--   * search_path = pg_catalog, public, pg_temp, если он другой или не задан.
-- EXECUTE рантайму — только тем, что зовёт приложение:
-- refresh_transformer_analytics() (src/services/analyticsService.js) и
-- refresh_mv_transformer_load() (src/services/mvRefreshService.js). Обе его
-- уже имеют (017, 020); GRANT повторён, чтобы не зависеть от истории площадки.
-- Остальным DEFINER-функциям не выдаётся ничего.
--
-- init/09 делает то же для refresh_transformer_analytics(), поэтому на чистом
-- bootstrap миграция меняет только обёртку из 020.
--
-- Идемпотентна; таблиц не трогает (блокировки — только на строки pg_proc).
-- Своего BEGIN/COMMIT нет — транзакцию даёт раннер (Q-31).

DO $r24_harden$
DECLARE
    f regprocedure;
    f_left text;
BEGIN
    FOR f IN
        SELECT p.oid::regprocedure
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef
           AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c
                        WHERE p.oid = f AND c = 'search_path=pg_catalog, public, pg_temp') THEN
            EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f);
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infrasafe_runtime') THEN
        IF to_regprocedure('public.refresh_transformer_analytics()') IS NOT NULL THEN
            GRANT EXECUTE ON FUNCTION public.refresh_transformer_analytics() TO infrasafe_runtime;
        END IF;
        IF to_regprocedure('public.refresh_mv_transformer_load()') IS NOT NULL THEN
            GRANT EXECUTE ON FUNCTION public.refresh_mv_transformer_load() TO infrasafe_runtime;
        END IF;
    END IF;

    -- [R-16] REVOKE от не-владельца без grant option — не ошибка, а WARNING и
    -- no-op. Поэтому итог проверяется по каталогу, а не по отсутствию ошибки.
    SELECT string_agg(p.oid::regprocedure::text, ', ') INTO f_left
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   WHERE a.grantee = 0);
    IF f_left IS NOT NULL THEN
        RAISE EXCEPTION '049: PUBLIC по-прежнему имеет права на SECURITY DEFINER функции: %', f_left
            USING HINT = 'Запустите миграцию от владельца функций или суперпользователя.';
    END IF;
END
$r24_harden$;
