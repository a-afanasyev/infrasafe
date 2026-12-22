-- Migration 053 — загрузка трансформатора по фазному напряжению (U-01)
--
-- Что было не так
-- ---------------
-- load_percent = Σ(I₁+I₂+I₃) × 0.4 / power_kva. Складываются токи трёх ФАЗ, а
-- 0,4 кВ — напряжение ЛИНЕЙНОЕ. Полная мощность — Σ Uф·Iф (или √3·Uл·I одной
-- фазы), поэтому загрузка завышалась в √3 ≈ 1,74 раза: 3 дома × 400 А на
-- 500 кВА — это 276 кВА (55 %), а представление показывало 96 %, и порог
-- CRITICAL 95 % срабатывал при настоящих 55 %.
--
-- Что теперь
-- ----------
-- Коэффициент 0.23 (номинальное фазное напряжение, кВ). Всё остальное — как в
-- 047. Тот же расчёт — alertQueries.getTransformerLoadSince.
--
-- Тип изменения: expand-only (имена и типы столбцов прежние). Повтор безопасен.
-- Своего BEGIN/COMMIT нет — транзакцию даёт раннер (Q-31). `init/01` синхронизирован.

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
            LEAST(100, COALESCE(SUM(pc.avg_amperage), 0) * 0.23 / t.power_kva * 100)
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
