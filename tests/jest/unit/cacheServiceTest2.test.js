'use strict';

/**
 * Extended CacheService tests covering:
 * - getTransformerAnalytics / setTransformerAnalytics with Redis path
 * - invalidatePattern with Redis path
 * - getMetrics / setMetrics (via generic get/set with metrics keys)
 * - getBuildings / setBuildings (via generic get/set with buildings keys)
 * - invalidateMetricsCaches / invalidateBuildingsCaches (via invalidatePattern)
 * - Automatic cleanup interval behavior
 * - close() with Redis client
 */

// Extends cacheServiceTest.test.js with Redis/advanced scenarios.

let CacheService;
let cacheService;
let redisClient;

beforeEach(() => {
    jest.resetModules();
    jest.mock('../../../src/utils/logger', () => ({
        info: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn()
    }));
    delete process.env.REDIS_URL;
    CacheService = require('../../../src/services/cacheService').constructor;
    cacheService = new CacheService();
    // [Sprint 4] redisClient is now a shared singleton; tests mock it via
    // the _setClientForTest seam rather than assigning to cacheService.redisClient
    // (which is a getter now).
    redisClient = require('../../../src/utils/redisClient');
});

afterEach(() => {
    if (cacheService && cacheService.cleanupTimer) {
        clearInterval(cacheService.cleanupTimer);
        cacheService.cleanupTimer = null;
    }
    if (redisClient && redisClient._reset) {
        redisClient._reset();
    }
});

// Helper: wire a mock as the active Redis client for the next call.
// ioredis exposes .status which the redisClient utility checks via isReady().
function installMockRedis(mock) {
    mock.status = 'ready';
    redisClient._setClientForTest(mock);
}

describe('CacheService — extended coverage', () => {
    // -------------------------------------------------------------------------
    // getTransformerAnalytics — edge cases
    // -------------------------------------------------------------------------
    describe('getTransformerAnalytics — memory TTL expiry', () => {
        it('deletes expired entry and returns null', async () => {
            cacheService.analyticsCache.set('transformer:99:analytics', {
                data: { load: 50 },
                timestamp: Date.now() - cacheService.memoryTTL - 1000
            });

            const result = await cacheService.getTransformerAnalytics(99);

            expect(result).toBeNull();
            expect(cacheService.analyticsCache.has('transformer:99:analytics')).toBe(false);
        });

        it('returns data when within memoryTTL', async () => {
            const data = { load: 85, efficiency: 0.92 };
            cacheService.analyticsCache.set('transformer:10:analytics', {
                data,
                timestamp: Date.now() - 1000 // 1 second ago, within 60s TTL
            });

            const result = await cacheService.getTransformerAnalytics(10);

            expect(result).toEqual(data);
        });
    });

    // -------------------------------------------------------------------------
    // getTransformerAnalytics — Redis fallback path
    // -------------------------------------------------------------------------
    describe('getTransformerAnalytics — simulated Redis path', () => {
        it('falls through to Redis when memory cache is empty and Redis is available', async () => {
            const mockRedisClient = {
                get: jest.fn().mockResolvedValue(JSON.stringify({ load: 70 })),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.getTransformerAnalytics(42);

            expect(result).toEqual({ load: 70 });
            // [Sprint 4] Redis keys are prefixed with the cache namespace.
            expect(mockRedisClient.get).toHaveBeenCalledWith('cache:transformer:42:analytics');
            // Should also be stored in memory cache now
            expect(cacheService.analyticsCache.has('transformer:42:analytics')).toBe(true);
        });

        it('returns null when Redis has no data', async () => {
            const mockRedisClient = {
                get: jest.fn().mockResolvedValue(null),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.getTransformerAnalytics(42);

            expect(result).toBeNull();
        });

        it('falls back to null on Redis error', async () => {
            const mockRedisClient = {
                get: jest.fn().mockRejectedValue(new Error('Redis timeout')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.getTransformerAnalytics(42);

            expect(result).toBeNull();
        });
    });

    // -------------------------------------------------------------------------
    // setTransformerAnalytics — Redis path
    // -------------------------------------------------------------------------
    describe('setTransformerAnalytics — Redis path', () => {
        it('writes to both memory and Redis', async () => {
            const mockRedisClient = {
                setex: jest.fn().mockResolvedValue('OK'),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.setTransformerAnalytics(7, { load: 60 });

            expect(cacheService.analyticsCache.has('transformer:7:analytics')).toBe(true);
            expect(mockRedisClient.setex).toHaveBeenCalledWith(
                'cache:transformer:7:analytics',
                cacheService.defaultTTL,
                JSON.stringify({ load: 60 })
            );
        });

        it('continues when Redis write fails', async () => {
            const mockRedisClient = {
                setex: jest.fn().mockRejectedValue(new Error('Redis write failed')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.setTransformerAnalytics(7, { load: 60 });

            // Memory cache should still have the data
            expect(cacheService.analyticsCache.has('transformer:7:analytics')).toBe(true);
        });
    });

    // [DE-5] Блок «invalidateTransformerCache — Redis path» удалён вместе с
    // методом. Покрытие не потеряно: Redis-путь живой инвалидации закреплён
    // ниже, в «invalidatePattern — Redis path», включая ветку отказа Redis.

    // -------------------------------------------------------------------------
    // Metrics caching via generic get/set
    // -------------------------------------------------------------------------
    describe('metrics caching', () => {
        it('stores and retrieves metrics data via generic methods', async () => {
            const metricsData = { voltage: 220, current: 5.5 };
            await cacheService.set('metrics:building:1:latest', metricsData, { ttl: 60 });

            const result = await cacheService.get('metrics:building:1:latest', { ttl: 60 });

            expect(result).toEqual(metricsData);
        });

        it('invalidates metrics caches via pattern', async () => {
            await cacheService.set('metrics:building:1:latest', { v: 1 });
            await cacheService.set('metrics:building:2:latest', { v: 2 });
            await cacheService.set('other:data', { v: 3 });

            await cacheService.invalidatePattern('metrics:');

            expect(cacheService.analyticsCache.has('metrics:building:1:latest')).toBe(false);
            expect(cacheService.analyticsCache.has('metrics:building:2:latest')).toBe(false);
            expect(cacheService.analyticsCache.has('other:data')).toBe(true);
        });
    });

    // -------------------------------------------------------------------------
    // Buildings caching via generic get/set
    // -------------------------------------------------------------------------
    describe('buildings caching', () => {
        it('stores and retrieves building data via generic methods', async () => {
            const buildingData = { building_id: 1, name: 'Building A' };
            await cacheService.set('building:1:with_controllers', buildingData, { ttl: 300 });

            const result = await cacheService.get('building:1:with_controllers', { ttl: 300 });

            expect(result).toEqual(buildingData);
        });

        it('invalidates building list caches via pattern', async () => {
            await cacheService.set('building:list:1:10:building_id:asc', { data: [] });
            await cacheService.set('building:list:2:10:building_id:asc', { data: [] });
            await cacheService.set('building:1:with_controllers', { building_id: 1 });

            await cacheService.invalidatePattern('building:list:');

            expect(cacheService.analyticsCache.has('building:list:1:10:building_id:asc')).toBe(false);
            expect(cacheService.analyticsCache.has('building:list:2:10:building_id:asc')).toBe(false);
            // Individual building cache should not be affected
            expect(cacheService.analyticsCache.has('building:1:with_controllers')).toBe(true);
        });
    });

    // -------------------------------------------------------------------------
    // Generic get — Redis path
    // -------------------------------------------------------------------------
    describe('get — Redis path', () => {
        it('fetches from Redis when memory is empty and Redis available', async () => {
            const mockRedisClient = {
                get: jest.fn().mockResolvedValue(JSON.stringify({ data: 'from-redis' })),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.get('some-key');

            expect(result).toEqual({ data: 'from-redis' });
            // Should also populate memory cache
            expect(cacheService.analyticsCache.has('some-key')).toBe(true);
        });

        it('returns null when Redis returns no data', async () => {
            const mockRedisClient = {
                get: jest.fn().mockResolvedValue(null),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.get('missing-key');

            expect(result).toBeNull();
        });

        it('returns null on Redis error', async () => {
            const mockRedisClient = {
                get: jest.fn().mockRejectedValue(new Error('Redis error')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            const result = await cacheService.get('error-key');

            expect(result).toBeNull();
        });
    });

    // -------------------------------------------------------------------------
    // Generic set — Redis path
    // -------------------------------------------------------------------------
    describe('set — Redis path', () => {
        it('writes to Redis when available', async () => {
            const mockRedisClient = {
                setex: jest.fn().mockResolvedValue('OK'),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('redis-key', { value: 42 }, { ttl: 120 });

            expect(mockRedisClient.setex).toHaveBeenCalledWith(
                'cache:redis-key',
                120,
                JSON.stringify({ value: 42 })
            );
        });

        it('uses default TTL when none provided', async () => {
            const mockRedisClient = {
                setex: jest.fn().mockResolvedValue('OK'),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('redis-key', { value: 42 });

            expect(mockRedisClient.setex).toHaveBeenCalledWith(
                'cache:redis-key',
                300, // default TTL
                JSON.stringify({ value: 42 })
            );
        });

        // [QA #363] blacklistToken передаёт TTL до истечения токена дробным
        // числом секунд, а Redis SETEX принимает только целое: «ERR value is
        // not an integer or out of range», и копия в Redis не писалась.
        it('rounds a fractional TTL up to whole seconds for SETEX; L1 keeps the exact TTL', async () => {
            const mockRedisClient = { setex: jest.fn().mockResolvedValue('OK'), del: jest.fn() };
            installMockRedis(mockRedisClient);

            await cacheService.set('frac', true, { ttl: 899.437 });

            expect(mockRedisClient.setex).toHaveBeenCalledWith('cache:frac', 900, 'true');
            expect(cacheService.analyticsCache.get('frac').ttl).toBeCloseTo(899437);
        });

        it('a TTL under one second still gives SETEX at least 1', async () => {
            const mockRedisClient = { setex: jest.fn().mockResolvedValue('OK'), del: jest.fn() };
            installMockRedis(mockRedisClient);

            await cacheService.set('tiny', true, { ttl: 0.2 });

            expect(mockRedisClient.setex).toHaveBeenCalledWith('cache:tiny', 1, 'true');
        });

        it.each([0, -5, Number.NaN])('ttl %p: nothing is cached and a stale copy is dropped', async (ttl) => {
            const mockRedisClient = { setex: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
            installMockRedis(mockRedisClient);
            await cacheService.set('gone', 'old', { ttl: 60 });
            mockRedisClient.setex.mockClear();

            await cacheService.set('gone', 'new', { ttl });

            expect(mockRedisClient.setex).not.toHaveBeenCalled();
            expect(mockRedisClient.del).toHaveBeenCalledWith('cache:gone');
            expect(cacheService.analyticsCache.has('gone')).toBe(false);
        });

        it('continues when Redis write fails', async () => {
            const mockRedisClient = {
                setex: jest.fn().mockRejectedValue(new Error('Redis write error')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('redis-key', { value: 42 });

            // Memory cache should still be populated
            expect(cacheService.analyticsCache.has('redis-key')).toBe(true);
        });
    });

    // -------------------------------------------------------------------------
    // invalidate — Redis path
    // -------------------------------------------------------------------------
    describe('invalidate — Redis path', () => {
        it('deletes from Redis when available', async () => {
            const mockRedisClient = {
                del: jest.fn().mockResolvedValue(1),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('del-key', { v: 1 });
            await cacheService.invalidate('del-key');

            expect(mockRedisClient.del).toHaveBeenCalledWith('cache:del-key');
            expect(cacheService.analyticsCache.has('del-key')).toBe(false);
        });

        it('continues when Redis delete fails', async () => {
            const mockRedisClient = {
                del: jest.fn().mockRejectedValue(new Error('Redis del error')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('del-key', { v: 1 });
            await cacheService.invalidate('del-key');

            expect(cacheService.analyticsCache.has('del-key')).toBe(false);
        });
    });

    // -------------------------------------------------------------------------
    // invalidatePattern — Redis path
    // -------------------------------------------------------------------------
    describe('invalidatePattern — Redis path', () => {
        it('scans and deletes matching keys from Redis', async () => {
            const mockRedisClient = {
                scan: jest.fn().mockResolvedValue(['0', ['metrics:1', 'metrics:2']]),
                del: jest.fn().mockResolvedValue(2),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.invalidatePattern('metrics');

            // [Sprint 4] Pattern scoped to cache namespace (cache:*).
            expect(mockRedisClient.scan).toHaveBeenCalledWith('0', 'MATCH', 'cache:*metrics*', 'COUNT', 100);
            expect(mockRedisClient.del).toHaveBeenCalledWith(['metrics:1', 'metrics:2']);
        });

        it('does not call del when no Redis keys match', async () => {
            const mockRedisClient = {
                scan: jest.fn().mockResolvedValue(['0', []]),
                del: jest.fn(),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.invalidatePattern('nomatch');

            expect(mockRedisClient.del).not.toHaveBeenCalled();
        });

        it('continues when Redis scan fails', async () => {
            const mockRedisClient = {
                scan: jest.fn().mockRejectedValue(new Error('Redis scan error')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            // Should not throw
            await expect(cacheService.invalidatePattern('pattern')).resolves.toBeUndefined();
        });
    });

    // -------------------------------------------------------------------------
    // clearAll — Redis path
    // [Sprint 4] No more flushDb — scoped SCAN+DEL within cache: namespace.
    // -------------------------------------------------------------------------
    describe('clearAll — Redis path', () => {
        it('scans+deletes only cache: keys when Redis available', async () => {
            const mockRedisClient = {
                scan: jest.fn().mockResolvedValue(['0', ['cache:k1', 'cache:k2']]),
                del: jest.fn().mockResolvedValue(2),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.clearAll();

            expect(cacheService.analyticsCache.size).toBe(0);
            expect(mockRedisClient.scan).toHaveBeenCalledWith('0', 'MATCH', 'cache:*', 'COUNT', 200);
            expect(mockRedisClient.del).toHaveBeenCalledWith(['cache:k1', 'cache:k2']);
        });

        it('continues when Redis scan fails', async () => {
            const mockRedisClient = {
                scan: jest.fn().mockRejectedValue(new Error('Redis scan error')),
                on: jest.fn(),
                connect: jest.fn().mockResolvedValue(undefined)
            };
            installMockRedis(mockRedisClient);

            await cacheService.set('key1', { v: 1 });
            await cacheService.clearAll();

            expect(cacheService.analyticsCache.size).toBe(0);
        });
    });

    // -------------------------------------------------------------------------
    // close — [Sprint 4] No longer touches Redis (shared singleton, closed
    // by src/server.js graceful shutdown). Just clears the cleanup timer.
    // -------------------------------------------------------------------------
    describe('close — timer cleanup only', () => {
        it('clears the cleanup timer', async () => {
            // Sanity: timer exists before close
            expect(cacheService.cleanupTimer).not.toBeNull();

            await cacheService.close();

            expect(cacheService.cleanupTimer).toBeNull();
        });

        it('is safe to call when timer is already null', async () => {
            cacheService.cleanupTimer = null;
            await expect(cacheService.close()).resolves.toBeUndefined();
        });
    });

    // -------------------------------------------------------------------------
    // Cleanup timer behavior
    // -------------------------------------------------------------------------
    describe('startCleanupTimer', () => {
        it('initializes a cleanup timer on construction', () => {
            expect(cacheService.cleanupTimer).not.toBeNull();
            expect(cacheService.cleanupTimer).toBeDefined();
        });
    });

    describe('cleanupMemoryCache — edge cases', () => {
        it('uses memoryTTL as default when entry has no ttl field', () => {
            cacheService.analyticsCache.set('no-ttl-key', {
                data: 'value',
                timestamp: Date.now() - cacheService.memoryTTL - 1000
                // no ttl field
            });

            cacheService.cleanupMemoryCache();

            expect(cacheService.analyticsCache.has('no-ttl-key')).toBe(false);
        });

        it('preserves entries that are still within their TTL', () => {
            cacheService.analyticsCache.set('fresh-key', {
                data: 'value',
                timestamp: Date.now(),
                ttl: 300000
            });

            cacheService.cleanupMemoryCache();

            expect(cacheService.analyticsCache.has('fresh-key')).toBe(true);
        });

        it('does nothing when cache is empty', () => {
            expect(cacheService.analyticsCache.size).toBe(0);

            cacheService.cleanupMemoryCache();

            expect(cacheService.analyticsCache.size).toBe(0);
        });
    });
});
