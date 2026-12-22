const db = require('../config/database');
const logger = require('../utils/logger');
const AlertRuleChange = require('./AlertRuleChange');

// [Sprint 10 PR-5] Whitelist of fields the admin UI can PATCH. Anything
// outside this list is rejected to prevent column-name injection or
// accidental edit of immutable identity fields (alert_type, severity).
const EDITABLE_FIELDS = Object.freeze({
    enabled:                     { type: 'boolean' },
    uk_category:                 { type: 'string', maxLen: 50 },
    uk_urgency:                  { type: 'string', maxLen: 50 },
    description:                 { type: 'string', maxLen: 500 },
    min_persistence_seconds:     { type: 'int', min: 1, max: 3600 },
    min_affected_buildings:      { type: 'int', min: 1, max: 100 },
    verification_grace_seconds:  { type: 'int', min: 60, max: 1800 },
    verification_window_seconds: { type: 'int', min: 60, max: 3600 },
    max_reopens_per_24h:         { type: 'int', min: 0, max: 20 },
    reopen_cooldown_min:         { type: 'int', min: 1, max: 1440 },
    reopen_urgency_bump:         { type: 'boolean' },
    // [B-009] Сезонное окно 'MM-DD'. nullable: null очищает окно (правило
    // снова круглогодичное). Задавать/снимать ОБА поля разом — парность
    // проверяется ниже и продублирована констрейнтом БД (миграция 041).
    season_from:                 { type: 'mmdd', nullable: true },
    season_to:                   { type: 'mmdd', nullable: true }
});

// [B-009] Тот же регекс, что в CHECK'е миграции 041 — 02-30/02-31 допускаются
// как граница осознанно (без года длину месяца не проверить, 02-29 обязана быть
// валидной).
const MMDD_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

// [S-INJ-6, аудит 05.11.2026] Все отказы валидации несут code='VALIDATION_ERROR':
// контроллер отличает их от сбоя БД и отдаёт 400 только на них. Раньше любая
// ошибка из update (в том числе текст pg об обрыве соединения) уходила
// администратору телом 400.
const invalid = (message) => {
    const err = new Error(message);
    err.code = 'VALIDATION_ERROR';
    return err;
};

function validateField(name, value) {
    // Object.hasOwn: EDITABLE_FIELDS['constructor'] / ['__proto__'] / ['toString']
    // истинны через прототип и проходили whitelist — дальше SQL падал на
    // «column does not exist», и его текст уходил клиенту.
    const spec = Object.hasOwn(EDITABLE_FIELDS, name) ? EDITABLE_FIELDS[name] : undefined;
    if (!spec) return { ok: false, error: `field "${name}" is not editable` };
    if (value === null) {
        return spec.nullable
            ? { ok: true }
            : { ok: false, error: `${name} must not be null` };
    }
    if (spec.type === 'mmdd') {
        if (typeof value !== 'string' || !MMDD_RE.test(value)) {
            return { ok: false, error: `${name} must be MM-DD (e.g. 10-15) or null` };
        }
        return { ok: true };
    }
    if (spec.type === 'boolean') {
        if (typeof value !== 'boolean') return { ok: false, error: `${name} must be boolean` };
    } else if (spec.type === 'int') {
        if (!Number.isInteger(value)) return { ok: false, error: `${name} must be integer` };
        if (spec.min !== undefined && value < spec.min) return { ok: false, error: `${name} must be ≥ ${spec.min}` };
        if (spec.max !== undefined && value > spec.max) return { ok: false, error: `${name} must be ≤ ${spec.max}` };
    } else if (spec.type === 'string') {
        if (typeof value !== 'string') return { ok: false, error: `${name} must be string` };
        if (spec.maxLen && value.length > spec.maxLen) return { ok: false, error: `${name} exceeds maxLen ${spec.maxLen}` };
    }
    return { ok: true };
}

class AlertRule {
    static async findAll() {
        try {
            const result = await db.query(
                'SELECT * FROM alert_rules ORDER BY alert_type, severity'
            );
            return result.rows;
        } catch (error) {
            logger.error(`AlertRule.findAll error: ${error.message}`);
            throw error;
        }
    }

    static async findById(id) {
        try {
            const result = await db.query(
                'SELECT * FROM alert_rules WHERE id = $1',
                [id]
            );
            return result.rows[0] || null;
        } catch (error) {
            logger.error(`AlertRule.findById error: ${error.message}`);
            throw error;
        }
    }

    /**
     * [Sprint 10 PR-5] Toggle enabled flag + write audit entry.
     * Preserves the old single-arg signature for backward compat
     * (callers without userId continue to work, audit just records null).
     */
    static async toggleEnabled(id, enabled, userId = null, reason = null) {
        try {
            const before = await AlertRule.findById(id);
            if (!before) return null;
            if (before.enabled === enabled) return before; // no-op, no audit

            // [U-15] Правка и журнал — одна транзакция: правило без следа в
            // журнале измениться не может.
            return await db.withTransaction(async (client) => {
                const result = await client.query(
                    `UPDATE alert_rules SET enabled = $1, updated_at = NOW()
                     WHERE id = $2 RETURNING *`,
                    [enabled, id]
                );
                if (!result.rows[0]) return null;
                await AlertRuleChange.createBatch([{
                    rule_id: id,
                    changed_by: userId,
                    field_name: 'enabled',
                    old_value: before.enabled,
                    new_value: enabled,
                    reason
                }], client);
                return result.rows[0];
            }, { context: 'AlertRule.toggleEnabled' });
        } catch (error) {
            logger.error(`AlertRule.toggleEnabled error: ${error.message}`);
            throw error;
        }
    }

    /**
     * [Sprint 10 PR-5] PATCH the rule with a subset of editable fields.
     * Validates each field against EDITABLE_FIELDS spec. Writes one audit
     * row per changed field (skipped if value didn't actually change).
     *
     * Returns { rule, changes } where `rule` is the updated row and
     * `changes` is the list of audit entries written (may be empty if
     * all provided values matched current).
     *
     * Throws on invalid field name, type, or out-of-range value.
     */
    static async update(id, fields, userId = null, reason = null) {
        if (!id) throw invalid('AlertRule.update: id is required');
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
            throw invalid('AlertRule.update: fields must be a plain object');
        }
        const fieldNames = Object.keys(fields);
        if (fieldNames.length === 0) throw invalid('AlertRule.update: at least one field required');

        // Validate all fields BEFORE touching the DB so an invalid value
        // doesn't leave a partial state.
        for (const name of fieldNames) {
            const check = validateField(name, fields[name]);
            if (!check.ok) throw invalid(`AlertRule.update: ${check.error}`);
        }

        const before = await AlertRule.findById(id);
        if (!before) return { rule: null, changes: [] };

        // [B-009] Парность сезонного окна проверяем на РЕЗУЛЬТИРУЮЩЕЙ строке,
        // а не на патче: PATCH обычно частичный, и «прислали только season_to»
        // законно, если season_from уже стоит. Констрейнт БД поймал бы это в
        // любом случае, но там ошибка прилетела бы 500-кой с текстом Postgres —
        // здесь она становится внятной 400.
        const seasonFrom = 'season_from' in fields ? fields.season_from : before.season_from;
        const seasonTo   = 'season_to'   in fields ? fields.season_to   : before.season_to;
        if ((seasonFrom === null || seasonFrom === undefined) !== (seasonTo === null || seasonTo === undefined)) {
            throw invalid(
                'AlertRule.update: season_from и season_to задаются и снимаются только вместе'
            );
        }

        // Filter to fields whose value actually changes
        const diffEntries = fieldNames
            .filter((name) => before[name] !== fields[name])
            .map((name) => ({ name, oldValue: before[name], newValue: fields[name] }));

        if (diffEntries.length === 0) {
            return { rule: before, changes: [] };
        }

        // Build dynamic UPDATE — column names are from the EDITABLE_FIELDS
        // whitelist (validated above), so no injection risk
        const setClauses = diffEntries.map((d, i) => `${d.name} = $${i + 2}`);
        setClauses.push('updated_at = NOW()');
        const sql = `UPDATE alert_rules SET ${setClauses.join(', ')} WHERE id = $1 RETURNING *`;
        const params = [id, ...diffEntries.map((d) => d.newValue)];

        // Audit log — one row per changed field
        const auditBatch = diffEntries.map((d) => ({
            rule_id: id,
            changed_by: userId,
            field_name: d.name,
            old_value: d.oldValue,
            new_value: d.newValue,
            reason
        }));
        // [U-15] Одна транзакция на правку и журнал.
        return db.withTransaction(async (client) => {
            const result = await client.query(sql, params);
            if (!result.rows[0]) return { rule: null, changes: [] };
            const changes = await AlertRuleChange.createBatch(auditBatch, client);
            return { rule: result.rows[0], changes };
        }, { context: 'AlertRule.update' });
    }

    static async findByTypeAndSeverity(alertType, severity) {
        try {
            const result = await db.query(
                'SELECT * FROM alert_rules WHERE alert_type = $1 AND severity = $2 AND enabled = true',
                [alertType, severity]
            );
            return result.rows[0] || null;
        } catch (error) {
            logger.error(`AlertRule.findByTypeAndSeverity error: ${error.message}`);
            throw error;
        }
    }

    // [AUD-006] Enabled-AGNOSTIC policy lookup for escalate-in-place. Unlike
    // findByTypeAndSeverity, this returns the row even when enabled=false: the
    // escalation still bumps the alert's severity in place (a disabled rule only
    // suppresses the UK notification). The `enabled` flag is surfaced so the
    // caller decides whether to notify. A null here is the fail-CLOSE signal —
    // no policy row means no escalation at all.
    static async findPolicyByTypeAndSeverity(alertType, severity) {
        try {
            const result = await db.query(
                'SELECT * FROM alert_rules WHERE alert_type = $1 AND severity = $2',
                [alertType, severity]
            );
            return result.rows[0] || null;
        } catch (error) {
            logger.error(`AlertRule.findPolicyByTypeAndSeverity error: ${error.message}`);
            throw error;
        }
    }

    /**
     * [Sprint 10 PR-5] Rules + per-rule activity stats for the admin UI
     * dashboard. Stats: count of alerts created in last `withinDays`
     * matching {alert_type, severity}; count of those that were sent to
     * УК via AlertRequestMap; count of reopens (alerts where
     * reopen_sequence > 1).
     */
    static async listWithStats(withinDays = 7) {
        try {
            const safeDays = Math.min(Math.max(parseInt(withinDays, 10) || 7, 1), 365);
            const result = await db.query(
                `SELECT
                    r.*,
                    COALESCE(stats.alert_count, 0)     AS alert_count,
                    COALESCE(stats.escalated_count, 0) AS escalated_count,
                    COALESCE(stats.reopen_count, 0)    AS reopen_count
                 FROM alert_rules r
                 LEFT JOIN LATERAL (
                    SELECT
                      COUNT(*) AS alert_count,
                      COUNT(*) FILTER (
                        WHERE EXISTS (
                          SELECT 1 FROM alert_request_map arm
                          WHERE arm.infrasafe_alert_id = a.alert_id
                            AND arm.status IN ('pending','sent','active','resolved')
                        )
                      ) AS escalated_count,
                      COUNT(*) FILTER (WHERE a.reopen_sequence > 1) AS reopen_count
                    FROM infrastructure_alerts a
                    WHERE a.type = r.alert_type
                      AND a.severity = r.severity
                      AND a.created_at >= NOW() - ($1::int * INTERVAL '1 day')
                 ) AS stats ON TRUE
                 ORDER BY r.alert_type, r.severity`,
                [safeDays]
            );
            return result.rows;
        } catch (error) {
            logger.error(`AlertRule.listWithStats error: ${error.message}`);
            throw error;
        }
    }
}

AlertRule.EDITABLE_FIELDS = EDITABLE_FIELDS;

module.exports = AlertRule;
