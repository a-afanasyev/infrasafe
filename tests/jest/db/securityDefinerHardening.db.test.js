/**
 * [R-24] SECURITY DEFINER функции (вне системных схем и расширений): права
 * только у владельца — рантайм лишь на двух функциях, которые зовёт приложение,
 * — и закреплённый search_path, где pg_temp стоит последним. CREATE на схеме
 * public — только у её владельца.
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

// Нарушители: DEFINER-функции вне системных схем и расширений, у которых есть
// получатель прав, кроме владельца (и рантайма на двух разрешённых), или
// search_path не закреплён с pg_temp в конце.
const VIOLATIONS = `
    SELECT p.oid::regprocedure::text AS fn,
           EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                   WHERE a.grantee <> p.proowner
                     AND NOT (pg_get_userbyid(a.grantee) = 'infrasafe_runtime'
                              AND p.oid IN (to_regprocedure('public.refresh_transformer_analytics()'),
                                            to_regprocedure('public.refresh_mv_transformer_load()')))) AS foreign_grant,
           NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c
                       WHERE c LIKE 'search_path=%pg_temp') AS unpinned
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
     ORDER BY 1`;
const FOREIGN_CREATE = `
    SELECT count(*)::int AS n
      FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
     WHERE n.nspname = 'public' AND a.privilege_type = 'CREATE' AND a.grantee <> n.nspowner`;

let client;
const violations = async () => (await client.query(VIOLATIONS)).rows.filter((r) => r.foreign_grant || r.unpinned);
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
        expect((await client.query(FOREIGN_CREATE)).rows[0].n).toBe(0);
        for (const fn of ['refresh_transformer_analytics()', 'refresh_mv_transformer_load()']) {
            expect(await canExec('infrasafe_runtime', fn)).toBe(true);
            expect(await canExec('r24_stranger', fn)).toBe(false);
        }
    });

    test('049 идемпотентна', async () => {
        await client.query(M049);
        expect(await violations()).toEqual([]);
    });

    test('неизвестная DEFINER-функция в любой схеме закрывается, включая EXECUTE рантайма из снимка 017', async () => {
        await client.query('CREATE SCHEMA r24_other');
        for (const fn of ['public.r24_stray()', 'r24_other.r24_stray2()']) {
            await client.query(`CREATE FUNCTION ${fn} RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`);
            await client.query(`GRANT EXECUTE ON FUNCTION ${fn} TO infrasafe_runtime, r24_stranger`);
        }
        expect((await violations()).map((r) => r.fn)).toEqual(['r24_other.r24_stray2()', 'r24_stray()']);
        await client.query(M049);
        expect(await violations()).toEqual([]);
        for (const fn of ['public.r24_stray()', 'r24_other.r24_stray2()']) {
            expect(await canExec('infrasafe_runtime', fn)).toBe(false);
            expect(await canExec('r24_stranger', fn)).toBe(false);
        }
    });

    test('049 падает, если CREATE на схеме public есть не только у владельца', async () => {
        await client.query('SAVEPOINT create_probe');
        await client.query('GRANT CREATE ON SCHEMA public TO r24_stranger');
        await expect(client.query(M049)).rejects.toMatchObject({
            message: expect.stringMatching(/^049: CREATE на схеме public есть не только у владельца: r24_stranger/),
        });
        await client.query('ROLLBACK TO SAVEPOINT create_probe');
    });
});
