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
-- Для КАЖДОЙ DEFINER-функции вне pg_catalog/information_schema (кроме объектов
-- расширений) — циклом по каталогу, а не по списку имён, чтобы закрыть и то,
-- чего в репозитории нет:
--   * снимаются права у всех, кроме владельца (PUBLIC и любые роли). Рантайм
--     сохраняет EXECUTE только на двух функциях, которые зовёт приложение:
--     refresh_transformer_analytics() (src/services/analyticsService.js) и
--     refresh_mv_transformer_load() (src/services/mvRefreshService.js); GRANT
--     им повторён, чтобы не зависеть от истории площадки. Снимок 017
--     (`GRANT EXECUTE ON ALL FUNCTIONS`) мог выдать рантайму и чужие DEFINER-
--     функции — они закрываются;
--   * search_path = pg_catalog, public, pg_temp, если он другой или не задан.
--
-- Итог проверяется по каталогу (REVOKE не владельцем — WARNING и no-op, R-16):
-- лишний получатель прав, незакреплённый search_path или CREATE на схеме public
-- у кого-то, кроме её владельца, роняют миграцию. Тот же инвариант по всей
-- чистой схеме проверяет CI (tests/migrate/fresh-bootstrap-check.sh).
--
-- init/09 делает то же для refresh_transformer_analytics(), поэтому на чистом
-- bootstrap миграция меняет только обёртку из 020.
--
-- Идемпотентна; таблиц не трогает (блокировки — только на строки pg_proc).
-- Своего BEGIN/COMMIT нет — транзакцию даёт раннер (Q-31).

DO $r24_harden$
DECLARE
    allowed oid[] := ARRAY[to_regprocedure('public.refresh_transformer_analytics()'),
                           to_regprocedure('public.refresh_mv_transformer_load()')];
    runtime oid := (SELECT oid FROM pg_roles WHERE rolname = 'infrasafe_runtime');
    f regprocedure;
    g oid;
    f_left text;
BEGIN
    FOR f IN
        SELECT p.oid::regprocedure
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    LOOP
        FOR g IN
            SELECT DISTINCT a.grantee
              FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE p.oid = f AND a.grantee <> p.proowner
               AND NOT (a.grantee = runtime AND f = ANY (allowed))
        LOOP
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %s', f,
                           CASE g WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g)) END);
        END LOOP;
        IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c
                        WHERE p.oid = f AND c = 'search_path=pg_catalog, public, pg_temp') THEN
            EXECUTE format('ALTER FUNCTION %s SET search_path = pg_catalog, public, pg_temp', f);
        END IF;
    END LOOP;

    IF runtime IS NOT NULL THEN
        IF allowed[1] IS NOT NULL THEN
            GRANT EXECUTE ON FUNCTION public.refresh_transformer_analytics() TO infrasafe_runtime;
        END IF;
        IF allowed[2] IS NOT NULL THEN
            GRANT EXECUTE ON FUNCTION public.refresh_mv_transformer_load() TO infrasafe_runtime;
        END IF;
    END IF;

    -- [R-16] Итог — по каталогу, а не по отсутствию ошибки.
    SELECT string_agg(p.oid::regprocedure::text, ', ') INTO f_left
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       AND (EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee <> p.proowner
                       AND NOT (a.grantee = runtime AND p.oid = ANY (allowed)))
            OR NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                            WHERE c LIKE 'search_path=%pg_temp'));
    IF f_left IS NOT NULL THEN
        RAISE EXCEPTION '049: SECURITY DEFINER функции с лишними правами или без закреплённого search_path: %', f_left
            USING HINT = 'Запустите миграцию от владельца функций или суперпользователя.';
    END IF;

    SELECT string_agg(DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, ', ') INTO f_left
      FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
     WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE' AND a.grantee <> n.nspowner;
    IF f_left IS NOT NULL THEN
        RAISE EXCEPTION '049: CREATE на схеме public есть не только у владельца: %', f_left
            USING HINT = 'REVOKE CREATE ON SCHEMA public FROM <роль>: через public подменяются объекты, которые находят DEFINER-функции.';
    END IF;
END
$r24_harden$;
