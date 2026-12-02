-- Migration 046 — журнал правок правил эскалации только на дозапись (Q-29)
--
-- Что было не так
-- ---------------
-- 029 выдавала роли рантайма на alert_rule_changes «узкий» набор
-- SELECT, INSERT. Но 017 задала ALTER DEFAULT PRIVILEGES FOR ROLE infrasafe_app:
-- каждая новая таблица, созданная этой ролью, сразу получает для
-- infrasafe_runtime SELECT, INSERT, UPDATE, DELETE. GRANT в 029 ничего не
-- сужал — приложение (и тот, кто им завладел) могло переписать или стереть
-- журнал «кто, что и когда менял в правилах».
--
-- Что делает миграция
-- -------------------
-- Отзывает у рантайма UPDATE, DELETE и TRUNCATE на журнале. Приложение журнал
-- только пишет и читает (src/models/AlertRuleChange.js: INSERT + SELECT).
-- ON DELETE CASCADE от alert_rules продолжает работать: ссылочное действие
-- выполняется от владельца таблицы журнала (infrasafe_app), а не от роли,
-- удаляющей правило (проверено в tests/jest/db/alertRuleChangesAppendOnly).
--
-- Постусловие (R-16): REVOKE от роли, которая не владелец таблицы и не
-- выдавала эти права, — лишь WARNING «no privileges could be revoked», и
-- миграция записалась бы применённой, ничего не сделав. .105 мигрирован
-- руками до 034, владелец журнала там может быть другим. Поэтому после REVOKE
-- права проверяются, и если хоть одно осталось — миграция падает.
--
-- Тип изменения: expand-only по смыслу — права, которыми код не пользуется.
-- Идемпотентна: повторный REVOKE ничего не меняет.

BEGIN;

DO $revoke_runtime$
DECLARE
    left_privs text;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infrasafe_runtime') THEN
        EXECUTE 'REVOKE UPDATE, DELETE, TRUNCATE ON alert_rule_changes FROM infrasafe_runtime';
        SELECT string_agg(p, ', ') INTO left_privs
          FROM unnest(ARRAY['UPDATE', 'DELETE', 'TRUNCATE']) AS p
         WHERE has_table_privilege('infrasafe_runtime', 'alert_rule_changes', p);
        IF left_privs IS NOT NULL THEN
            RAISE EXCEPTION '046: у infrasafe_runtime остались % на alert_rule_changes — REVOKE от роли % ничего не снял', left_privs, current_user
                USING HINT = 'Права выдал не ' || current_user || ' и он не владелец таблицы (владелец: '
                    || (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'alert_rule_changes'::regclass)
                    || '). Сверьте владельца и грантора: \dp alert_rule_changes; '
                    || 'затем REVOKE UPDATE, DELETE, TRUNCATE ON alert_rule_changes FROM infrasafe_runtime от владельца или суперпользователя и повторите migrate up.';
        END IF;
    END IF;
END
$revoke_runtime$;

COMMIT;
