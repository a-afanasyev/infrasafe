-- legacy-snapshot-fixture.sql — R-26: поверх КАНОНИЧЕСКОЙ базы воссоздаёт
-- объекты, которыми база, поднятая из старого снимка (до #364), отличается от
-- канона. Синтетика уровня схемы: ни данных, ни выгрузок с площадок.
--
-- fresh-bootstrap-check.sh клонирует чистую базу, накладывает этот файл,
-- применяет 050 и требует отпечаток, равный database/schema-reference.txt.
-- Новое расхождение старого снимка — новая строка здесь и шаг в 050.

\set ON_ERROR_STOP on
BEGIN;

-- logs: секционированная по timestamp, две секции на ноябрь–декабрь 2025,
-- PK (log_id, timestamp), log_level varchar(20) nullable, без DEFAULT у
-- timestamp и без details.
ALTER SEQUENCE logs_log_id_seq OWNED BY NONE;
DROP TABLE logs;
CREATE TABLE logs (
    log_id bigint NOT NULL DEFAULT nextval('logs_log_id_seq'::regclass),
    "timestamp" timestamptz NOT NULL,
    log_level varchar(20),
    message text NOT NULL,
    PRIMARY KEY (log_id, "timestamp")
) PARTITION BY RANGE ("timestamp");
ALTER SEQUENCE logs_log_id_seq OWNED BY logs.log_id;
CREATE INDEX idx_logs_timestamp ON logs ("timestamp");
CREATE INDEX idx_logs_level ON logs (log_level);
CREATE TABLE logs_prev_month PARTITION OF logs FOR VALUES FROM ('2025-11-01 00:00:00+00') TO ('2025-12-01 00:00:00+00');
CREATE TABLE logs_current_month PARTITION OF logs FOR VALUES FROM ('2025-12-01 00:00:00+00') TO ('2026-01-01 00:00:00+00');

-- Представление, которое код не читает.
CREATE VIEW active_controllers AS
 SELECT c.controller_id, c.serial_number, b.name AS building_name, b.town, c.status,
        c.last_heartbeat, now() - c.last_heartbeat AS heartbeat_age
   FROM controllers c JOIN buildings b ON c.building_id = b.building_id
  WHERE c.status::text = 'active'::text;

-- Лишние индексы и два непартиальных вместо партиальных.
CREATE INDEX idx_buildings_address_gin ON buildings USING gin (to_tsvector('russian'::regconfig, address));
CREATE INDEX idx_cold_water_sources_status ON cold_water_sources (status);
CREATE INDEX idx_cold_water_sources_type ON cold_water_sources (source_type);
CREATE INDEX idx_heat_sources_status ON heat_sources (status);
CREATE INDEX idx_heat_sources_type ON heat_sources (source_type);
DROP INDEX idx_buildings_cold_water_source;
CREATE INDEX idx_buildings_cold_water_source ON buildings (cold_water_source_id);
DROP INDEX idx_buildings_heat_source;
CREATE INDEX idx_buildings_heat_source ON buildings (heat_source_id);

-- users: столбцы password/active (индекс idx_users_active — по active),
-- email/password_hash без NOT NULL.
ALTER TABLE users ADD COLUMN password text, ADD COLUMN active boolean DEFAULT true;
DROP INDEX idx_users_active;
CREATE INDEX idx_users_active ON users (active);
ALTER TABLE users ALTER COLUMN email DROP NOT NULL, ALTER COLUMN password_hash DROP NOT NULL;

-- lines: DEFAULT 0 у length_km/voltage_kv.
ALTER TABLE lines ALTER COLUMN length_km SET DEFAULT 0, ALTER COLUMN voltage_kv SET DEFAULT 0;

-- FK infrastructure_alerts под именами fk_*.
ALTER TABLE infrastructure_alerts RENAME CONSTRAINT infrastructure_alerts_acknowledged_by_fkey TO fk_infrastructure_alerts_acknowledged_by;
ALTER TABLE infrastructure_alerts RENAME CONSTRAINT infrastructure_alerts_resolved_by_fkey TO fk_infrastructure_alerts_resolved_by;

-- Остаток от снятого postgis_tiger_geocoder.
CREATE EXTENSION fuzzystrmatch WITH SCHEMA public;

COMMIT;
