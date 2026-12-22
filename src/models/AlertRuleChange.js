'use strict';

/**
 * [Sprint 10 PR-5] AlertRuleChange audit log model.
 *
 * Records every field-level edit of `alert_rules` made through the admin
 * UI. Writes are per-field (one row per field change), so a PATCH that
 * updates 3 fields creates 3 audit rows — gives operator a clean timeline
 * for revert / "who tuned this last week" lookups.
 *
 * Schema: see database/migrations/029_alert_rule_changes.sql
 */

const db = require('../config/database');
const logger = require('../utils/logger');

class AlertRuleChange {
    /**
     * Журнал правки правила: по строке на изменённое поле. [U-15] Пишется
     * клиентом транзакции самой правки (AlertRule) — вместе с ней или никак.
     */
    static async createBatch(changes, client) {
        const inserted = [];
        for (const c of changes) {
            const result = await client.query(
                `INSERT INTO alert_rule_changes
                    (rule_id, changed_by, field_name, old_value, new_value, reason, changed_at)
                 VALUES ($1, $2, $3, $4, $5, $6, NOW())
                 RETURNING *`,
                [
                    c.rule_id, c.changed_by || null, c.field_name,
                    c.old_value === null || c.old_value === undefined ? null : String(c.old_value),
                    c.new_value === null || c.new_value === undefined ? null : String(c.new_value),
                    c.reason || null
                ]
            );
            inserted.push(result.rows[0]);
        }
        return inserted;
    }

    /**
     * Fetch change history for a rule, most-recent first. Limit clamped
     * to 200 to avoid runaway responses (UI uses a modal with pagination
     * if more is needed; for typical "what changed this week?" 50 covers).
     */
    static async findByRuleId(ruleId, limit = 50) {
        try {
            const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
            const result = await db.query(
                `SELECT arc.id, arc.rule_id, arc.changed_by, arc.changed_at,
                        arc.field_name, arc.old_value, arc.new_value, arc.reason,
                        u.username AS changed_by_username
                 FROM alert_rule_changes arc
                 LEFT JOIN users u ON u.user_id = arc.changed_by
                 WHERE arc.rule_id = $1
                 ORDER BY arc.changed_at DESC
                 LIMIT $2`,
                [ruleId, safeLimit]
            );
            return result.rows;
        } catch (error) {
            logger.error(`AlertRuleChange.findByRuleId error: ${error.message}`);
            throw error;
        }
    }
}

module.exports = AlertRuleChange;
