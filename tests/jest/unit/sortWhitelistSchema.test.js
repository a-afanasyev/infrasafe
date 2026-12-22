/**
 * [U-07] Белый список сортировки сверяется с эталоном схемы: имя, которого нет
 * в таблице, проходит проверку и падает в Postgres 500-й (42703).
 */
const fs = require('fs');
const path = require('path');
const { allowedSortColumns } = require('../../../src/utils/queryValidation');

const reference = fs.readFileSync(path.join(__dirname, '../../../database/schema-reference.txt'), 'utf8');
const TABLES = { water_sources: 'cold_water_sources' };
// Псевдонимы, которые админ-контроллеры переводят через sortAliasMap.
const ALIASES = { transformers: ['id'], lines: ['id'] };

test.each(Object.keys(allowedSortColumns))('%s: все столбцы сортировки есть в схеме', (entity) => {
    const table = TABLES[entity] || entity;
    const missing = allowedSortColumns[entity].filter((column) =>
        !(ALIASES[entity] || []).includes(column) && !reference.includes(`\ncolumn\t${table}.${column}\t`));

    expect(missing).toEqual([]);
});
