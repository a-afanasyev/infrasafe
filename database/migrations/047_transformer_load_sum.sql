-- Migration 047: загрузка трансформатора — сумма по домам, а не средний ток
--
-- Что было не так (вторая проверка #352, 29.11.2026, R-01)
-- ---------------------------------------------------------
-- `load_percent` в `mv_transformer_load_realtime` (012 → 042) считался как
-- AVG(ph1+ph2+ph3) по ВСЕМ строкам метрик ВСЕХ контроллеров трансформатора —
-- то есть средний ток одного контроллера, а не ток трансформатора. Каждый
-- контроллер меряет фидер своего дома, и трансформатор несёт их СУММУ. На
-- стенде: три дома по 400 А под 500 кВА показывали 32 % вместо 96 %, пороги
-- 85/95 % достигались, только если один дом перегружал трансформатор в одиночку.
-- Вдобавок LEFT JOIN подмешивал в среднее нули: контроллер без метрик за сутки
-- и дом без контроллера давали строку с NULL-током → COALESCE → 0.
--
-- Что теперь
-- ----------
--   * per_controller — средний ток КАЖДОГО контроллера за сутки (по строкам, где
--     есть хоть одна фаза тока: строка только с датчиком протечки не «0 А»);
--   * avg_total_amperage — СУММА этих средних = средний ток трансформатора;
--     load_percent = avg_total_amperage × 0.4 / power_kva × 100, LEAST(100);
--   * метрики берутся только у домов, для которых трансформатор ОСНОВНОЙ:
--     дом на резерве питается от своего основного, и в сумму он попал бы дважды
--     (решение 29.11 — подтвердить у владельца);
--   * контроллер без метрик в сумму не входит (раньше разбавлял среднее нулём);
--   * нет метрик вовсе → 0, а не NULL, как и прежде (читатели ждут число);
--   * avg_total_voltage — среднее по сэмплам тех же контроллеров (без нулей от
--     пустых строк), recent_metrics_count и last_metric_time — по ним же.
-- Имена и типы столбцов прежние. Тот же расчёт текущей загрузки —
-- alertQueries.getTransformerLoadSince (последний сэмпл на контроллер, сумма).
--
-- DROP + CREATE, как в 042: REPLACE у материализованных представлений нет. Имя
-- сохраняется, поэтому SECURITY DEFINER обёртка `refresh_mv_transformer_load()`
-- из 020 и `refresh_transformer_analytics()` продолжают работать без изменений.
-- Владелец — роль, выполняющая миграцию (infrasafe_app), как и раньше.
-- Повторный прогон безопасен (DROP IF EXISTS). Тип изменения — expand-only по
-- схеме: столбцы и их типы те же, старый образ читает представление как прежде.

BEGIN;

DROP MATERIALIZED VIEW IF EXISTS mv_transformer_load_realtime;

CREATE MATERIALIZED VIEW mv_transformer_load_realtime AS
WITH per_controller AS (
    SELECT
        m.controller_id,
        AVG(COALESCE(m.amperage_ph1, 0) + COALESCE(m.amperage_ph2, 0) + COALESCE(m.amperage_ph3, 0))
            FILTER (WHERE m.amperage_ph1 IS NOT NULL OR m.amperage_ph2 IS NOT NULL OR m.amperage_ph3 IS NOT NULL)
            AS avg_amperage,
        SUM(COALESCE(m.electricity_ph1, 0) + COALESCE(m.electricity_ph2, 0) + COALESCE(m.electricity_ph3, 0))
            AS sum_voltage,
        COUNT(*) AS samples,
        COUNT(*) FILTER (WHERE m.timestamp > NOW() - INTERVAL '1 hour') AS recent_samples,
        MAX(m.timestamp) AS last_metric_time
    FROM metrics m
    WHERE m.timestamp > NOW() - INTERVAL '24 hours'
    GROUP BY m.controller_id
)
SELECT
    t.transformer_id AS id,
    t.name,
    t.power_kva AS capacity_kva,
    t.status,
    t.latitude,
    t.longitude,

    COUNT(DISTINCT b.building_id) as buildings_count,
    COUNT(DISTINCT c.controller_id) as controllers_count,
    COUNT(DISTINCT CASE WHEN c.status = 'online' THEN c.controller_id END) as active_controllers_count,

    COALESCE(SUM(pc.sum_voltage) / NULLIF(SUM(pc.samples), 0), 0) as avg_total_voltage,
    COALESCE(SUM(pc.avg_amperage), 0) as avg_total_amperage,

    CASE
        WHEN t.power_kva > 0 THEN
            LEAST(100, COALESCE(SUM(pc.avg_amperage), 0) * 0.4 / t.power_kva * 100)
        ELSE 0
    END as load_percent,

    MAX(pc.last_metric_time) as last_metric_time,
    COALESCE(SUM(pc.recent_samples), 0)::bigint as recent_metrics_count

FROM transformers t
LEFT JOIN buildings b ON b.primary_transformer_id = t.transformer_id
                      OR b.backup_transformer_id = t.transformer_id
LEFT JOIN controllers c ON c.building_id = b.building_id
LEFT JOIN per_controller pc ON pc.controller_id = c.controller_id
                           AND b.primary_transformer_id = t.transformer_id
GROUP BY t.transformer_id, t.name, t.power_kva, t.status, t.latitude, t.longitude;

-- UNIQUE по id обязателен: без него REFRESH ... CONCURRENTLY в обёртке 020
-- откажется работать.
CREATE UNIQUE INDEX idx_mv_transformer_load_id
    ON mv_transformer_load_realtime (id);
CREATE INDEX idx_mv_transformer_load_percent
    ON mv_transformer_load_realtime (load_percent DESC);
CREATE INDEX idx_mv_transformer_load_status
    ON mv_transformer_load_realtime (status);

-- Права пересоздаются вместе с объектом (как в 042): рантайму — только SELECT.
DO $grant_runtime$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infrasafe_runtime') THEN
        EXECUTE 'GRANT SELECT ON mv_transformer_load_realtime TO infrasafe_runtime';
    END IF;
END
$grant_runtime$;

COMMIT;
