'use strict';

/**
 * [A-15] Quick start обязан упоминать шаг миграций.
 *
 * `database/init/` доводит базу только до миграции 017 — всё, что появилось
 * позже, применяет раннер. Пока README об этом молчал, «поднять стек с нуля»
 * означало получить схему, отставшую от кода: нет `uk_outbox`, нет
 * `alert_verifications`, нет сезонных колонок, а вход ломается на
 * `sessions_revoked_at` из миграции 043 — колонке, которую читает auth-проекция.
 *
 * Подтверждено дважды: аудитом 08.09.2026 и независимо — подъёмом стека с нуля
 * 12.09.2026.
 *
 * Тест сторожит не текст, а ФАКТ наличия шага: инструкция, из которой выпал
 * обязательный шаг, выглядит рабочей ровно до первого чистого тома.
 *
 * [N-16] Каждый PR, добавляющий миграцию, обязан обновить диапазоны миграций в
 * README (`003–NNN`, `018–NNN`) — иначе здесь упадёт тест диапазонов.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../../');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

/** Номер последней миграции в каталоге — верхняя граница схемы. */
function latestMigrationNumber() {
    const files = fs.readdirSync(path.join(ROOT, 'database/migrations'))
        .filter((f) => /^\d{3}_.*\.sql$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    return Math.max(...files.map((f) => parseInt(f.slice(0, 3), 10)));
}

/** До какой миграции доводит init-схема (её baseline-файл). */
function initBaselineNumber() {
    const baseline = fs.readFileSync(
        path.join(ROOT, 'database/init/99_schema_migrations_baseline.sql'),
        'utf8'
    );
    // Строки вида `('017_runtime_role.sql', '<checksum>')` — берём номер файла.
    const nums = [...baseline.matchAll(/\('(\d{3})_[^']*\.sql'/g)].map((m) => parseInt(m[1], 10));
    expect(nums.length).toBeGreaterThan(0);
    return Math.max(...nums);
}

describe('[A-15] инструкция подъёма с нуля не теряет шаг миграций', () => {
    test('quick start называет запуск раннера', () => {
        expect(README).toMatch(/scripts\/migrate\.sh up/);
    });

    test('рядом сказано, что init-схема неполна', () => {
        // Без объяснения шаг выглядит необязательным и выпадает первым.
        expect(README).toMatch(/database\/init\/.*(доводит|только до)|только до миграции 017/s);
    });

    test('init-схема ДЕЙСТВИТЕЛЬНО отстаёт от каталога миграций', () => {
        // Сторож сторожа: если однажды init начнёт доводить схему до конца,
        // предупреждение в README станет ложью, и тест об этом скажет.
        const baseline = initBaselineNumber();
        const latest = latestMigrationNumber();
        expect(latest).toBeGreaterThan(baseline);
    });

    test('номер миграции, до которой доводит init, совпадает с baseline', () => {
        const m = README.match(/только до миграции (\d{3})/);
        expect(m).not.toBeNull();
        expect(parseInt(m[1], 10)).toBe(initBaselineNumber());
    });

    test('[N-16] диапазоны миграций в README не отстают от каталога', () => {
        // «003-044», «018–043+» пережили миграции 045–047: закрытый диапазон
        // обязан кончаться последней миграцией каталога.
        // Диапазон считается миграционным, если слово «миграц» стоит на его
        // строке или строкой выше (в quick start фраза переносится).
        const latest = latestMigrationNumber();
        const lines = README.split('\n');
        const uppers = lines.flatMap((line, i) => (
            /миграц/i.test(`${lines[i - 1] || ''}\n${line}`)
                ? [...line.matchAll(/\b\d{3}\s*[-–]\s*(\d{3})\b/g)].map((m) => parseInt(m[1], 10))
                : []
        ));
        expect(uppers.length).toBeGreaterThan(0);
        uppers.forEach((upper) => expect(upper).toBe(latest));
    });

    test('[N-16] quick start не предлагает поднимать unified локально', () => {
        // unified — боевой compose: внешние сети и сертификаты, локально он не поднимется.
        expect(README).not.toMatch(/docker compose -f docker-compose\.unified\.yml up/);
    });
});

describe('[N-48] database/migrations/README.md', () => {
    const MIGRATIONS_README = fs.readFileSync(path.join(ROOT, 'database/migrations/README.md'), 'utf8');

    test('таблица «Список миграций» — сплошная и называет каждую миграцию каталога', () => {
        const section = MIGRATIONS_README.split('## Список миграций')[1].split('\n## ')[0];
        // Пустая строка внутри таблицы рвёт её: строки ниже markdown не рисует.
        const table = section.trim().split('\n');
        table.forEach((line) => expect(line).toMatch(/^\|/));
        const files = fs.readdirSync(path.join(ROOT, 'database/migrations'))
            .filter((f) => /^\d{3}_.*\.sql$/.test(f));
        files.forEach((f) => expect([f, table.some((l) => l.includes(`\`${f}\``))]).toEqual([f, true]));
    });

    test('init не называется «полной схемой»', () => {
        expect(MIGRATIONS_README).not.toMatch(/Полная схема/i);
    });
});
