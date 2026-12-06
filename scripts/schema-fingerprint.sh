#!/usr/bin/env bash
#
# schema-fingerprint.sh — отпечаток схемы базы InfraSafe по системному каталогу (N-02).
#
# Печатает по строке на объект схемы public: отношения, столбцы (тип, NOT NULL,
# DEFAULT), индексы, ограничения, функции (md5 определения), триггеры,
# представления, права (ВСЕ записи ACL отношений, функций и схемы public,
# получатель 0 — `PUBLIC`; неявные права по умолчанию раскрыты через
# acldefault, чтобы пропавший `REVOKE … FROM PUBLIC` был виден), default
# privileges, расширения и schema_migrations. Объекты расширений (PostGIS)
# исключены; владельцы и права владельца на собственный объект — тоже: имя
# владельца законно различается между площадками. Строки отсортированы COLLATE "C", поэтому
# вывод двух баз сравнивается обычным diff.
#
# Эталон чистого bootstrap (database/init + `scripts/migrate.sh up`) лежит в
# database/schema-reference.txt; CI пересобирает его с нуля и падает на любой
# разнице (tests/migrate/fresh-bootstrap-check.sh). Сверка площадки с эталоном:
#
#     scripts/schema-fingerprint.sh <контейнер-postgres> | diff database/schema-reference.txt -
#
# Только чтение: запрос идёт в транзакции read-only, по локальному сокету
# контейнера. Переменные: PG_SUPERUSER (по умолчанию infrasafe_app), второй
# аргумент — имя базы (по умолчанию infrasafe).
#
set -Eeuo pipefail

CONTAINER="${1:-}"; DB="${2:-infrasafe}"
PG_SUPERUSER="${PG_SUPERUSER:-infrasafe_app}"
[ -n "$CONTAINER" ] || { echo "использование: $0 <контейнер-postgres> [база]" >&2; exit 1; }

docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' "$CONTAINER" \
    psql -X -q -v ON_ERROR_STOP=1 -U "$PG_SUPERUSER" -d "$DB" -tA <<'SQL'
WITH ext_dep AS (
    SELECT objid FROM pg_depend WHERE deptype = 'e'
), rel AS (
    SELECT c.oid, c.relname, c.relkind, c.relowner,
           coalesce(c.relacl, acldefault(CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END::"char", c.relowner)) AS acl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.oid NOT IN (SELECT objid FROM ext_dep)
), fn AS (
    SELECT p.oid, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig, p.prokind,
           p.proowner, coalesce(p.proacl, acldefault('f', p.proowner)) AS acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.oid NOT IN (SELECT objid FROM ext_dep)
), line AS (
    SELECT 'extension' || E'\t' || extname || E'\t' || extversion AS l FROM pg_extension
    UNION ALL
    SELECT 'relation' || E'\t' || relname || E'\t' || relkind::text FROM rel WHERE relkind IN ('r','p','v','m','S','f')
    UNION ALL
    SELECT 'partition' || E'\t' || c.relname || E'\t' || p.relname
      FROM pg_inherits i JOIN rel c ON c.oid = i.inhrelid JOIN rel p ON p.oid = i.inhparent
      WHERE c.relkind IN ('r','p')
    UNION ALL
    SELECT 'column' || E'\t' || r.relname || '.' || a.attname || E'\t' || format_type(a.atttypid, a.atttypmod)
           || E'\t' || CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END
           || E'\t' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
      FROM rel r JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE r.relkind IN ('r','p','v','m','f')
    UNION ALL
    SELECT 'index' || E'\t' || pg_get_indexdef(oid) FROM rel WHERE relkind IN ('i','I')
    UNION ALL
    SELECT 'constraint' || E'\t' || r.relname || E'\t' || con.conname || E'\t' || pg_get_constraintdef(con.oid)
      FROM pg_constraint con JOIN rel r ON r.oid = con.conrelid
    UNION ALL
    SELECT 'trigger' || E'\t' || pg_get_triggerdef(t.oid)
      FROM pg_trigger t JOIN rel r ON r.oid = t.tgrelid WHERE NOT t.tgisinternal
    UNION ALL
    SELECT 'view' || E'\t' || relname || E'\t' || md5(pg_get_viewdef(oid)) FROM rel WHERE relkind IN ('v','m')
    UNION ALL
    SELECT 'function' || E'\t' || sig || E'\t' || md5(pg_get_functiondef(oid)) FROM fn WHERE prokind IN ('f','p')
    UNION ALL
    SELECT 'grant' || E'\t' || r.relname || E'\t' || CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
           || E'\t' || string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
      FROM rel r CROSS JOIN LATERAL aclexplode(r.acl) x
      WHERE r.relkind IN ('r','p','v','m','S','f') AND x.grantee <> r.relowner
      GROUP BY r.relname, x.grantee
    UNION ALL
    SELECT 'grant' || E'\t' || f.sig || E'\t' || CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
           || E'\t' || string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
      FROM fn f CROSS JOIN LATERAL aclexplode(f.acl) x
      WHERE x.grantee <> f.proowner
      GROUP BY f.sig, x.grantee
    UNION ALL
    SELECT 'grant' || E'\tschema ' || n.nspname || E'\t' || CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END
           || E'\t' || string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) x
      WHERE n.nspname = 'public' AND x.grantee <> n.nspowner
      GROUP BY n.nspname, x.grantee
    UNION ALL
    SELECT 'default-grant' || E'\t' || pg_get_userbyid(d.defaclrole) || E'\t' || d.defaclobjtype::text || E'\t'
           || CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || E'\t'
           || string_agg(x.privilege_type, ',' ORDER BY x.privilege_type)
      FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) x
      WHERE x.grantee <> d.defaclrole
      GROUP BY d.defaclrole, d.defaclobjtype, x.grantee
    UNION ALL
    SELECT 'migration' || E'\t' || filename || E'\t' || checksum FROM schema_migrations
)
-- Dump/restore re-parses CHECK and partial-index predicates, and the server
-- deparses `col IN ('a','b')` on a varchar column in two equivalent shapes:
-- `= ANY ((ARRAY['a'::character varying, …])::text[])` when created by DDL and
-- `= ANY (ARRAY[('a'::character varying)::text, …])` after a restore. Both are
-- folded to `= ANY (ARRAY['a'::character varying, …])`, otherwise every host
-- that was ever restored would differ from the reference by spelling alone.
SELECT fp FROM (
    SELECT regexp_replace(
             regexp_replace(l, '\(''([^'']*)''::character varying\)::text', '''\1''::character varying', 'g'),
             '\(\(ARRAY\[([^]]*)\]\)::text\[\]\)', '(ARRAY[\1])', 'g') AS fp
      FROM line
) normalized ORDER BY fp COLLATE "C";
SQL
