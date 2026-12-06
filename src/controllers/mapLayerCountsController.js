// [B-024] Public controller for the map layer panel object counts.
// Mounted at GET /api/map-layer-counts (no auth — see PUBLIC_ROUTES in
// src/routes/index.js). Returns ONLY aggregate integers so anonymous map
// visitors get honest layer counts instead of (0); no row detail is exposed.

'use strict';

const MapLayerCounts = require('../models/MapLayerCounts');
const cacheService = require('../services/cacheService');
const logger = require('../utils/logger');

// [S-AUTH-8] Публичный эндпоинт без кэша делал восемь count(*) на КАЖДЫЙ
// запрос анонима. Счётчики слоёв меняются редко; 15 с — как у /buildings-metrics.
const CACHE_KEY = 'map-layer-counts';
const CACHE_TTL_SECONDS = 15;

async function getMapLayerCounts(req, res, next) {
    try {
        let data = await cacheService.get(CACHE_KEY, { ttl: CACHE_TTL_SECONDS });
        if (!data) {
            data = await MapLayerCounts.getCounts();
            await cacheService.set(CACHE_KEY, data, { ttl: CACHE_TTL_SECONDS });
        }
        res.json({ data });
    } catch (error) {
        // [R2-05] Route through errorHandler for the canonical envelope
        // { success:false, error:{ message, status } } — which also hides the
        // 500 detail from the client (the old inline JSON leaked it).
        logger.error(`getMapLayerCounts error: ${error.message}`);
        next(error);
    }
}

module.exports = { getMapLayerCounts };
