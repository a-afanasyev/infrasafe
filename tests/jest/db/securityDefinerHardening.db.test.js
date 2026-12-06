/**
 * [R-24] SECURITY DEFINER функции схемы public: не исполняемы через PUBLIC и с
 * закреплённым search_path, где pg_temp стоит последним.
 *
 * Права и proconfig — свойства каталога, мок их не видит. Цепочка собирается
 * текстами из репозитория: функция из init/01, флип в DEFINER из init/09,
 * обёртка из 020, затем 049. Всё в одной транзакции с ROLLBACK.
 *
 * Тот же инвариант по ВСЕЙ канонической схеме (и по сведённой legacy-базе)
 * проверяет tests/migrate/fresh-bootstrap-check.sh.
 *
 * Запуск: npm run test:db.
 */

const fs = require('fs');
const path = require('path');

const db = require('../../../src/config/database');

const DB_NAME = process.env.DB_NAME || '';
if (!/test/i.test(DB_NAME)) {
    throw new Error(`[R-24] Отказ: DB_NAME='${DB_NAME}' не похоже на тестовую базу.`);
}

const ROOT = path.join(__dirname, '../../../database');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pick = (sql, re, what) => {
    const m = re.exec(sql);
    if (!m) throw new Error(`[R-24] не найдено: ${what}`);
    return m[0];
};

const FN_01 = pick(read('init/01_init_database.sql'),
    /CREATE OR REPLACE FUNCTION refresh_transformer_analytics\(\)[\s\S]*?\$\$ LANGUAGE plpgsql;/,
    'init/01 refresh_transformer_analytics');
const SECDEF_09 = read('init/09_runtime_role.sql');
const INIT_09_SECDEF = pick(SECDEF_09, /DO \$sec_def_09\$[\s\S]*?\$sec_def_09\$;/, 'init/09 sec_def');
const M020 = read('migrations/020_mv_refresh_definer_wrapper.sql');
const M049 = read('migrations/049_security_definer_hardening.sql');

// Нарушители: DEFINER-функции public (кроме объектов расширений), которые
// исполняет PUBLIC или у которых search_path не закреплён с pg_temp в конце.
const VIOLATIONS = `
    SELECT p.oid::regprocedure::text AS fn,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_exec,
           NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                       WHERE c LIKE 'search_path=%' AND c LIKE '%pg_temp') AS unpinned
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
     ORDER BY 1`;

let client;
const violations = async () => (await client.query(VIOLATIONS)).rows.filter((r) => r.public_exec || r.unpinned);
const canExec = async (role, fn) => (await client.query(
    'SELECT has_function_privilege($1, $2, \'EXECUTE\') AS ok', [role, fn],
)).rows[0].ok;

beforeAll(async () => {
    await db.init();
    client = await db.getPool().connect();
    await client.query('BEGIN');
    await client.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'infrasafe_runtime') THEN CREATE ROLE infrasafe_runtime NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'r24_stranger') THEN CREATE ROLE r24_stranger NOLOGIN; END IF;
    END $$`);
    await client.query(FN_01);
    // 017/init-09: снимок EXECUTE на все функции рантайму, затем флип в DEFINER.
    await client.query('GRANT EXECUTE ON FUNCTION public.refresh_transformer_analytics() TO infrasafe_runtime');
    await client.query(INIT_09_SECDEF);
    await client.query(M020);
});

afterAll(async () => {
    if (client) {
        await client.query('ROLLBACK');
        client.release();
    }
    await db.close();
});

describe('[R-24] SECURITY DEFINER в public', () => {
    test('без 049 refresh_mv_transformer_load не закреплён с pg_temp (находка воспроизводится)', async () => {
        const fns = (await violations()).map((r) => r.fn);
        expect(fns).toContain('refresh_mv_transformer_load()');
    });

    test('после 049 нарушителей нет; рантайм по-прежнему вызывает обе функции, посторонний — нет', async () => {
        await client.query(M049);
        expect(await violations()).toEqual([]);
        for (const fn of ['refresh_transformer_analytics()', 'refresh_mv_transformer_load()']) {
            expect(await canExec('infrasafe_runtime', fn)).toBe(true);
            expect(await canExec('r24_stranger', fn)).toBe(false);
        }
    });

    test('049 идемпотентна', async () => {
        await client.query(M049);
        expect(await violations()).toEqual([]);
    });

    test('DEFINER-функция, которую не знает ни одна миграция, тоже закрывается', async () => {
        await client.query('CREATE FUNCTION public.r24_stray() RETURNS int LANGUAGE sql SECURITY DEFINER AS \'SELECT 1\'');
        expect((await violations()).map((r) => r.fn)).toEqual(['r24_stray()']);
        await client.query(M049);
        expect(await violations()).toEqual([]);
        // приложение её не вызывает — рантайму ничего не выдано
        expect(await canExec('infrasafe_runtime', 'r24_stray()')).toBe(false);
    });
});
