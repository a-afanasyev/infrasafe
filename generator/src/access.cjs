'use strict';

// [S-PERIM-13] Доступ к генератору: CORS только по списку, bearer-токен на
// изменяющих эндпоинтах. CommonJS — чтобы jest основного репозитория мог
// проверить его без ESM-обвязки.

const crypto = require('crypto');

/** GENERATOR_CORS_ORIGINS → массив; по умолчанию пусто (CORS выключен). */
function parseOrigins(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Без токена (dev) — пропускает; с токеном — только `Authorization: Bearer <токен>`. */
function requireToken(token) {
  const expected = token ? Buffer.from(token) : null;
  return (req, res, next) => {
    if (!expected) return next();
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const given = m ? Buffer.from(m[1]) : null;
    // timingSafeEqual требует равной длины; длина токена секретом не считается.
    if (given && given.length === expected.length && crypto.timingSafeEqual(given, expected)) return next();
    return res.status(401).json({ success: false, message: 'Нужен токен генератора (Authorization: Bearer …)' });
  };
}

/**
 * Токен изменяющих эндпоинтов — обязателен ВСЕГДА (не только в production).
 * Пусто или заглушка из .env.example — отказ старта. Единственный обход —
 * явный GENERATOR_ALLOW_NO_AUTH=true для локальных опытов: тогда '' и
 * эндпоинты открыты (вызывающий обязан громко об этом сказать в лог).
 */
function resolveApiToken(env) {
  const token = String(env.GENERATOR_API_TOKEN || '').trim();
  if (token && token !== 'CHANGE_ME') return token;
  if (env.GENERATOR_ALLOW_NO_AUTH === 'true') return '';
  throw new Error('GENERATOR_API_TOKEN не задан (или заглушка CHANGE_ME): генератор без токена не запускается; '
    + 'для локальных опытов без входа — GENERATOR_ALLOW_NO_AUTH=true');
}

module.exports = { parseOrigins, requireToken, resolveApiToken };
