'use strict';

const db = require('../../config/database');
const sharedThresholds = require('../../config/thresholds');
const { alertTypeFamily, ALERT_RECENT_WINDOW_SECONDS } = require('./alertConstants');

/**
 * [AUD-012] Stateless read-only SQL helpers extracted from alertService.js
 * (delegate-only split). Each takes only its args, reads `db` + sharedThresholds
 * (same module instances the unit tests mock), and references no `this`.
 * alertService keeps thin `this._x` delegators so the spied/direct-called
 * surface (e.g. _classifyVoltageSeverity, _recentVoltageMetric) is unchanged.
 */

// [AUD-001 PR-B] Current transformer load, bypassing the 24h-averaged MV and
// the cache, so a recovered transformer doesn't reopen on stale samples.
// [R-01] Load = SUM over controllers of each controller's current (each one
// measures its own building's feeder) — the MV formula since migration 053,
// LEAST(100, Σ total_amperage × 0.23 / power_kva × 100). [U-01] 0.23 kV is the
// PHASE voltage: total_amperage adds up three phase currents, so the line
// voltage (0.4) would overstate the load by √3. Only buildings for
// which this transformer is PRIMARY count (a backup-fed building draws from its
// primary). A controller with no sample since `observationSince` is left out of
// the sum (SUM ignores it) instead of diluting it.
//
// Per controller:
//   holdSeconds = null → its latest sample (verify mode, unchanged semantics);
//   holdSeconds = N    → [R-02] the MINIMUM over its samples from the latest one
//                        at least N s old (and not its newest) up to now: the
//                        load that held throughout the last N s. ≥2 samples per
//                        controller, so one spike sample never counts; a
//                        controller without such a pair is left out.
// Only rows that carry current (a leak-only row is not "0 A").
// Returns null when no controller contributes.
//
// [R-22] Because a silent controller drops out of the sum, the sum alone can't
// tell "healthy" from "partial": 3 × 400 A on 287.5 kVA is 96 %, and with
// one controller silent it reads 64 %. So the result also carries
//   expected_controllers     — primary-fed controllers not put into
//                              'maintenance' by an operator (or contributing
//                              now). [R-25] Not "had current in the last 24 h":
//                              a controller silent for over a day dropped out
//                              of the expected set and the sum looked complete.
//                              Same rule as the stale-telemetry gauge
//                              (observability/metrics.js, expected_controllers);
//   contributing_controllers — those that made it into the sum.
// contributing < expected → the sum is a lower bound: valid evidence of
// overload, not of health (see checkTransformerLoad).
async function getTransformerLoadSince(transformerId, observationSince, holdSeconds = null) {
    const result = await db.query(
        `SELECT
             t.name,
             t.power_kva AS capacity_kva,
             COUNT(DISTINCT b.building_id) AS buildings_count,
             COUNT(m.ts) AS sample_count,
             MAX(m.ts) AS last_metric_time,
             CASE WHEN t.power_kva > 0 THEN
                 LEAST(100, SUM(m.total) FILTER (WHERE m.ts IS NOT NULL) * 0.23 / t.power_kva * 100)
             ELSE 0 END AS load_percent,
             COUNT(DISTINCT c.controller_id) FILTER (WHERE m.ts IS NOT NULL) AS contributing_controllers,
             COUNT(DISTINCT c.controller_id) FILTER (
                 WHERE b.primary_transformer_id = t.transformer_id
                   AND (m.ts IS NOT NULL OR c.status IS DISTINCT FROM 'maintenance')
             ) AS expected_controllers
         FROM transformers t
         LEFT JOIN buildings b
             ON (t.transformer_id = b.primary_transformer_id OR t.transformer_id = b.backup_transformer_id)
         LEFT JOIN controllers c ON b.building_id = c.building_id
         LEFT JOIN LATERAL (
             SELECT MIN(w.total) AS total, MAX(w.timestamp) AS ts
             FROM (
                 SELECT r.*,
                        MAX(r.timestamp) FILTER (
                            WHERE r.rn > 1 AND r.timestamp <= NOW() - make_interval(secs => $3::int)
                        ) OVER () AS anchor
                 FROM (
                     SELECT timestamp,
                            COALESCE(amperage_ph1,0) + COALESCE(amperage_ph2,0) + COALESCE(amperage_ph3,0) AS total,
                            ROW_NUMBER() OVER (ORDER BY timestamp DESC) AS rn
                     FROM metrics
                     WHERE controller_id = c.controller_id AND timestamp > $2
                       AND (amperage_ph1 IS NOT NULL OR amperage_ph2 IS NOT NULL OR amperage_ph3 IS NOT NULL)
                 ) r
             ) w
             WHERE CASE WHEN $3::int IS NULL THEN w.rn = 1 ELSE w.timestamp >= w.anchor END
         ) m ON b.primary_transformer_id = t.transformer_id
         WHERE t.transformer_id = $1
         GROUP BY t.transformer_id, t.name, t.power_kva`,
        [transformerId, observationSince, holdSeconds]
    );
    const row = result.rows[0];
    if (!row || parseInt(row.sample_count, 10) === 0) {
        return null; // no controller has a usable sample in the window
    }
    return {
        name: row.name,
        capacity_kva: row.capacity_kva == null ? null : Number(row.capacity_kva), // NUMERIC → строка
        buildings_count: parseInt(row.buildings_count, 10),
        load_percent: parseFloat(row.load_percent),
        last_metric_time: row.last_metric_time,
        expected_controllers: parseInt(row.expected_controllers, 10),
        contributing_controllers: parseInt(row.contributing_controllers, 10)
    };
}

// [AUD-001 PR-B] Freshness probe: the latest profile sample written AFTER
// observationSince (= the resolve/enqueue moment). Returns:
//   null  — no fresh sample (sensor silent since resolve)
//   false — latest fresh sample is healthy (recovered)
//   true  — latest fresh sample is anomalous (fault may still hold)
// Per-profile predicate; voltage uses the warn band (any phase out).
async function latestProfileSampleAnomalous(profile, controllerId, observationSince) {
    if (profile === 'leak') {
        const r = await db.query(
            `SELECT leak_sensor FROM metrics
             WHERE controller_id = $1 AND leak_sensor IS NOT NULL AND timestamp > $2
             ORDER BY timestamp DESC LIMIT 1`,
            [controllerId, observationSince]
        );
        if (r.rows.length === 0) return null;
        return r.rows[0].leak_sensor === true;
    }
    if (profile === 'heating') {
        const { heating } = sharedThresholds;
        const r = await db.query(
            `SELECT hot_water_in_temp FROM metrics
             WHERE controller_id = $1 AND hot_water_in_temp IS NOT NULL AND timestamp > $2
             ORDER BY timestamp DESC LIMIT 1`,
            [controllerId, observationSince]
        );
        if (r.rows.length === 0) return null;
        return r.rows[0].hot_water_in_temp < heating.hot_water_in_critical;
    }
    if (profile === 'voltage') {
        const { voltage } = sharedThresholds;
        const r = await db.query(
            `SELECT electricity_ph1, electricity_ph2, electricity_ph3 FROM metrics
             WHERE controller_id = $1
               AND (electricity_ph1 IS NOT NULL OR electricity_ph2 IS NOT NULL OR electricity_ph3 IS NOT NULL)
               AND timestamp > $2
             ORDER BY timestamp DESC LIMIT 1`,
            [controllerId, observationSince]
        );
        if (r.rows.length === 0) return null;
        const row = r.rows[0];
        const out = (v) => v != null && (v < voltage.warn_min || v > voltage.warn_max);
        return out(row.electricity_ph1) || out(row.electricity_ph2) || out(row.electricity_ph3);
    }
    return null;
}

// [FE-119 Phase 2] The single phase voltage furthest OUTSIDE the working band
// [warn_min, warn_max] in the recent window — the value that best explains the
// alert. Scans per-phase min/max (a low sag and a high spike are both
// candidates) and returns the most-deviant. Defensive: null (no throw) when
// the query yields nothing or every phase sits within band.
async function recentVoltageMetric(controllerId) {
    const { voltage } = sharedThresholds;
    const result = await db.query(
        `SELECT MIN(electricity_ph1) AS ph1_min, MAX(electricity_ph1) AS ph1_max,
                MIN(electricity_ph2) AS ph2_min, MAX(electricity_ph2) AS ph2_max,
                MIN(electricity_ph3) AS ph3_min, MAX(electricity_ph3) AS ph3_max
         FROM metrics
         WHERE controller_id = $1
           AND timestamp >= NOW() - INTERVAL '${ALERT_RECENT_WINDOW_SECONDS} seconds'`,
        [controllerId]
    );
    const row = result && result.rows && result.rows[0] ? result.rows[0] : null;
    if (!row) return null;
    const candidates = [row.ph1_min, row.ph1_max, row.ph2_min, row.ph2_max, row.ph3_min, row.ph3_max]
        .filter((v) => v != null)
        .map(Number)
        .filter((v) => !Number.isNaN(v));
    let best = null;
    let bestDev = 0;
    for (const v of candidates) {
        const dev = v < voltage.warn_min
            ? voltage.warn_min - v
            : (v > voltage.warn_max ? v - voltage.warn_max : 0);
        if (dev > bestDev) { bestDev = dev; best = v; }
    }
    return best;
}

// [B-005 / Sprint 11] Classify the current voltage condition. Returns
// 'CRITICAL', 'WARNING', or null. Looks back 600s — long enough to
// catch a sustained fault but short enough to avoid stale data from
// a previous incident. The actual persistence-gate (≥2 samples
// spanning ≥ min_persistence_seconds) runs inside createAlert.
// [AUD-001 PR-B] sinceTimestamp (verify mode) clamps the window to
// post-resolve telemetry: timestamp > GREATEST(NOW() - 600s, observationSince).
// Without it the 600s lookback would re-classify pre-resolve samples.
/**
 * [A-05] ВСЕ уровни, присутствующие в окне, от высшего к низшему.
 *
 * Прежде эта функция отдавала один — высший — уровень, и на нём выбор
 * заканчивался. Дальше persistence-gate отказывал одиночному критическому
 * выбросу, а устойчивые WARNING-сэмплы как WARNING уже никто не проверял: тот
 * единственный критический сэмпл оставался в 600-секундном окне и продолжал
 * выбирать CRITICAL. Реальная авария не порождала тревоги до конца окна.
 *
 * Возвращая список, функция оставляет выбор вызывающему: тот берёт высший
 * уровень, ПРОШЕДШИЙ свой gate (у каждого уровня своё правило и свой
 * min_persistence_seconds).
 */
async function voltageSeverityCandidates(controllerId, sinceTimestamp = null) {
    const { voltage } = sharedThresholds;
    const params = [controllerId, voltage.warn_min, voltage.warn_max, voltage.crit_min, voltage.crit_max];
    let sinceClause = '';
    if (sinceTimestamp) {
        params.push(sinceTimestamp);
        sinceClause = `AND timestamp > $${params.length}::timestamptz`;
    }
    const result = await db.query(
        `SELECT
            COUNT(*) FILTER (
                WHERE electricity_ph1 NOT BETWEEN $2 AND $3
                   OR electricity_ph2 NOT BETWEEN $2 AND $3
                   OR electricity_ph3 NOT BETWEEN $2 AND $3
            ) AS warn_samples,
            COUNT(*) FILTER (
                WHERE (CASE WHEN electricity_ph1 NOT BETWEEN $2 AND $3 THEN 1 ELSE 0 END)
                    + (CASE WHEN electricity_ph2 NOT BETWEEN $2 AND $3 THEN 1 ELSE 0 END)
                    + (CASE WHEN electricity_ph3 NOT BETWEEN $2 AND $3 THEN 1 ELSE 0 END) >= 2
                  OR electricity_ph1 NOT BETWEEN $4 AND $5
                  OR electricity_ph2 NOT BETWEEN $4 AND $5
                  OR electricity_ph3 NOT BETWEEN $4 AND $5
            ) AS crit_samples
        FROM metrics
        WHERE controller_id = $1
          AND (electricity_ph1 IS NOT NULL OR electricity_ph2 IS NOT NULL OR electricity_ph3 IS NOT NULL)
          AND timestamp >= NOW() - INTERVAL '${ALERT_RECENT_WINDOW_SECONDS} seconds'
          ${sinceClause}`,
        params
    );
    const warnSamples = parseInt(result.rows[0].warn_samples, 10);
    const critSamples = parseInt(result.rows[0].crit_samples, 10);
    const candidates = [];
    if (critSamples > 0) candidates.push('CRITICAL');
    if (warnSamples > 0) candidates.push('WARNING');
    return candidates;
}

// [B-005 / Sprint 11] Совместимый вход: высший уровень, ПРИСУТСТВУЮЩИЙ в окне.
// Используется verify-режимом, где уровень выбирается по пост-resolve данным, а
// гейт работает в continuous-fault семантике.
async function classifyVoltageSeverity(controllerId, sinceTimestamp = null) {
    const candidates = await voltageSeverityCandidates(controllerId, sinceTimestamp);
    return candidates.length ? candidates[0] : null;
}

// [FE-119] Worst (lowest) sub-threshold ГВС temperature in the recent
// window — the value the rule fired on. Defensive: returns null (no throw)
// when the query yields nothing, so a metric-fetch failure never blocks the
// alert (metric_value just stays null).
async function recentHeatingMinTemp(controllerId) {
    const { heating } = sharedThresholds;
    const result = await db.query(
        `SELECT MIN(hot_water_in_temp) AS min_temp
         FROM metrics
         WHERE controller_id = $1
           AND hot_water_in_temp IS NOT NULL
           AND hot_water_in_temp < $2
           AND timestamp >= NOW() - INTERVAL '${ALERT_RECENT_WINDOW_SECONDS} seconds'`,
        [controllerId, heating.hot_water_in_critical]
    );
    const v = result && result.rows && result.rows[0] ? result.rows[0].min_temp : null;
    return v == null ? null : Number(v);
}

// [B-005 / Sprint 11] Quick predicate — is there at least one sub-
// threshold hot_water_in_temp reading in the recent window? Used by
// checkHeating to short-circuit on healthy controllers.
async function hasRecentHeatingAnomaly(controllerId) {
    const { heating } = sharedThresholds;
    const result = await db.query(
        `SELECT 1
         FROM metrics
         WHERE controller_id = $1
           AND hot_water_in_temp IS NOT NULL
           AND hot_water_in_temp < $2
           AND timestamp >= NOW() - INTERVAL '${ALERT_RECENT_WINDOW_SECONDS} seconds'
         LIMIT 1`,
        [controllerId, heating.hot_water_in_critical]
    );
    return result.rows.length > 0;
}

// [Q-03] Кортеж (тип инфраструктуры, id, тип алерта) уже «чей-то»: оператор
// его подавил, либо по нему идёт верификация после закрытия заявки (до конца
// окна или lease — дальше застрявшая строка не держит кортеж вечно). Обычная телеметрия в
// это время алертов не создаёт: переоткрытием владеет верификатор (grace, квота,
// цепочка). В обеих таблицах infrastructure_id — INTEGER, в алертах — varchar:
// нечисловой id там встретиться не может, поэтому в SQL его не шлём вовсе.
// [R-03] Верификация сопоставляется по семейству: закрытый
// TRANSFORMER_CRITICAL_OVERLOAD на верификации глушит и TRANSFORMER_OVERLOAD
// того же трансформатора (на стенде новый алерт приходил именно другим типом).
// [R-21] Подавление — по ТОЧНОМУ типу, как и проверка верификатора
// (AlertSuppression.isActive): оператор, заглушивший OVERLOAD на сутки, не
// должен молча заглушить и CRITICAL_OVERLOAD, который больше никто не покажет.
// [R-08] Строка верификации остаётся pending и после window_until, пока жив
// lease отправки (dispatch_lease_until, миграция 034, до 240 с): поздний
// переоткрывающий алерт верификатора привяжется к ней — значит, и обычный путь
// в этот зазор молчит.
const PG_INT_MAX = 2147483647;
async function isTupleMutedOrVerifying(infraType, infraId, alertType) {
    const id = Number(infraId);
    if (!Number.isInteger(id) || id < 0 || id > PG_INT_MAX) {
        return false;
    }
    const result = await db.query(
        `SELECT EXISTS (
                    SELECT 1 FROM alert_suppressions
                    WHERE infrastructure_type = $1 AND infrastructure_id = $2 AND alert_type = $3
                      AND cleared_at IS NULL AND suppress_until > NOW()
                ) OR EXISTS (
                    SELECT 1 FROM alert_verifications
                    WHERE infrastructure_type = $1 AND infrastructure_id = $2 AND alert_type = ANY($4)
                      AND status = 'pending'
                      AND (window_until > NOW() OR dispatch_lease_until > NOW())
                ) AS owned`,
        [infraType, id, alertType, alertTypeFamily(alertType)]
    );
    return result.rows[0].owned === true;
}

module.exports = {
    isTupleMutedOrVerifying,
    voltageSeverityCandidates,
    getTransformerLoadSince,
    latestProfileSampleAnomalous,
    recentVoltageMetric,
    classifyVoltageSeverity,
    recentHeatingMinTemp,
    hasRecentHeatingAnomaly
};
