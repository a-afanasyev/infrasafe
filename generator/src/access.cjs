'use strict';

// [S-PERIM-13] Доступ к генератору: CORS только по списку, bearer-токен на
// изменяющих эндпоинтах. CommonJS — чтобы jest основного репозитория мог
// проверить его без ESM-обвязки.

const crypto = require('crypto');

/** GENERATOR_CORS_ORIGINS → массив; по умолчанию пусто (CORS выключен). */
function parseOrigins(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

const digest = (s) => crypto.createHash('sha256').update(s).digest();

/** Без токена (dev) — пропускает; с токеном — только `Authorization: Bearer <токен>`. */
function requireToken(token) {
  const expected = token ? digest(token) : null;
  return (req, res, next) => {
    if (!expected) return next();
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    if (m && crypto.timingSafeEqual(digest(m[1]), expected)) return next();
    return res.status(401).json({ success: false, message: 'Нужен токен генератора (Authorization: Bearer …)' });
  };
}

/** В production генератор без токена (или с заглушкой из .env.example) не стартует. */
function assertStartup(env) {
  const token = String(env.GENERATOR_API_TOKEN || '').trim();
  if (env.NODE_ENV === 'production' && (!token || token === 'CHANGE_ME')) {
    throw new Error('GENERATOR_API_TOKEN не задан: в production генератор без токена не запускается');
  }
}

module.exports = { parseOrigins, requireToken, assertStartup };
