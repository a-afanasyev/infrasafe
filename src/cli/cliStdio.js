'use strict';

/**
 * stdout CLI — только результат (ключ подключения 2FA и т. п.), всё служебное —
 * в stderr. Иначе строки dotenv («injected env …»), «DB connected» и отладочный
 * SQL смешивались с ключом, и `… > token.txt` уносил в файл лог.
 *
 * Подключать ПЕРВЫМ require точки входа: dotenv печатает при `config()`, а его
 * зовут config/database и config/env при загрузке.
 */

process.env.DOTENV_CONFIG_QUIET = 'true';

const winston = require('winston');
const logger = require('../utils/logger');

const ALL_LEVELS = Object.fromEntries(Object.keys(winston.config.npm.levels).map((level) => [level, true]));
// `|| []` — в тестах logger подменён моком без транспортов.
for (const transport of logger.transports || []) {
    if (transport instanceof winston.transports.Console) transport.stderrLevels = ALL_LEVELS;
}
