-- Migration 052 — секция DEFAULT для analytics_history (R-29)
--
-- Что было не так
-- ---------------
-- `analytics_history` секционирована по `analysis_date`, но секции заводит
-- только init (01_init_database.sql) — на месяц bootstrap'а и предыдущий.
-- Новых секций не создаёт никто, поэтому `archive_daily_analytics()` падала
-- на первой же вставке за дату вне них («no partition of relation
-- "analytics_history" found for row»). Приложение функцию пока не вызывает.
--
-- Что делает миграция
-- -------------------
-- Добавляет секцию DEFAULT: строки за даты без своей секции ложатся в неё.
-- Ограничение: если позже заводить помесячные секции, строки их диапазона
-- сначала нужно перенести из DEFAULT, иначе CREATE ... PARTITION OF упадёт.
--
-- Тип изменения: expand-only. Идемпотентна: IF NOT EXISTS. Своего
-- BEGIN/COMMIT нет — транзакцию даёт раннер (Q-31). `init/01` синхронизирован.

CREATE TABLE IF NOT EXISTS analytics_history_default
PARTITION OF analytics_history DEFAULT;
