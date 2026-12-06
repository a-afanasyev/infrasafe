const express = require('express');
const buildingRoutes = require('./buildingRoutes');
const controllerRoutes = require('./controllerRoutes');
const metricRoutes = require('./metricRoutes');
const authRoutes = require('./authRoutes');
const buildingMetricsRoutes = require('./buildingMetricsRoutes');
const ukRequestsMetricsRoutes = require('./ukRequestsMetricsRoutes');
const ukBuildingsMetricsRoutes = require('./ukBuildingsMetricsRoutes');
const mapLayerCountsRoutes = require('./mapLayerCountsRoutes');
const analyticsRoutes = require('./analyticsRoutes');
const alertRoutes = require('./alertRoutes');
const adminRoutes = require('./adminRoutes');
const transformerRoutes = require('./transformerRoutes');
const lineRoutes = require('./lineRoutes');
const waterSourceRoutes = require('./waterSourceRoutes');
const heatSourceRoutes = require('./heatSourceRoutes');
const waterLineRoutes = require('./waterLineRoutes');
const waterSupplierRoutes = require('./waterSupplierRoutes');
const powerAnalyticsRoutes = require('./powerAnalyticsRoutes');
const webhookRoutes = require('./webhookRoutes');
const integrationRoutes = require('./integrationRoutes');
// [1A-FU-S-M2] CSP violation reports — public, rate-limited, log-only.
const cspReportRoutes = require('./cspReportRoutes');
const metricController = require('../controllers/metricController');
const { authenticateJWT } = require('../middleware/auth');
const csrfOriginGuard = require('../middleware/csrfOriginGuard');
const mutationAudit = require('../middleware/mutationAudit');
const { applyTelemetryRateLimit, applyTelemetrySerialRateLimit } = require('../middleware/rateLimiter');
const { verifyTelemetryHmac } = require('../middleware/telemetryHmac');
const { createError } = require('../utils/helpers');

const router = express.Router();

/**
 * @swagger
 * components:
 *   securitySchemes:
 *     bearerAuth:
 *       type: http
 *       scheme: bearer
 *       bearerFormat: JWT
 *
 * security:
 *   - bearerAuth: []
 *
 * paths:
 *   /metrics/telemetry:
 *     post:
 *       summary: Получить телеметрию от устройства
 *       security: []  # Отключаем требование авторизации для этого маршрута
 *       description: >
 *         Принимает сэмпл контроллера и сохраняет его как метрику. Контракт (поля, типы, единицы, диапазоны, метка времени, подпись) —
 *         docs/architecture/telemetry-contract.md; в коде —
 *         src/config/telemetryContract.js.
 *       requestBody:
 *         required: true
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required:
 *                 - serial_number
 *               properties:
 *                 serial_number:
 *                   type: string
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                 metrics:
 *                   type: object
 *       responses:
 *         201:
 *           description: Телеметрия успешно получена и сохранена
 *         400:
 *           description: Тело запроса — не JSON-объект
 *         401:
 *           description: Подпись x-telemetry-signature отсутствует или неверна
 *         422:
 *           description: Нарушение контракта; перечень полей — error.details
 *         429:
 *           description: Превышен лимит по IP или по серийному номеру
 *         404:
 *           description: Контроллер не найден
 */
// Специальные маршруты, для которых не требуется аутентификация
// Маршрут телеметрии должен быть доступен без аутентификации
// [H-3] verifyTelemetryHmac is dormant until TELEMETRY_HMAC_SECRET is set —
// see src/middleware/telemetryHmac.js for the rollout contract.
// [Q-23] Лимит по IP — до подписи; по серийному номеру — после подписи и
// только для существующего контроллера.
router.post('/metrics/telemetry', applyTelemetryRateLimit, verifyTelemetryHmac,
    metricController.resolveTelemetryController, applyTelemetrySerialRateLimit,
    metricController.receiveTelemetry);

// [1A-FU-S-M2] CSP violation sink. MUST be mounted BEFORE the
// default-deny authenticateJWT middleware below — the browser cannot
// attach an Authorization header to report-uri POSTs by spec.
router.use('/csp-report', cspReportRoutes);

// Default-deny: все маршруты требуют JWT, кроме явного allowlist
const PUBLIC_ROUTES = [
    { method: 'POST', path: '/auth/login' },
    // [R2-01] /auth/register removed from the public allowlist: there is no
    // self-registration UI (users are admin-created), and a public register
    // endpoint let anyone cross the internet→authenticated boundary. It now
    // requires auth (default-deny below) + isAdmin (authRoutes.js) so that
    // registration is an admin operation ("admin creates users").
    { method: 'POST', path: '/auth/refresh' },
    { method: 'POST', path: '/auth/verify-2fa' },
    { method: 'POST', path: '/auth/setup-2fa' },
    { method: 'POST', path: '/auth/confirm-2fa' },
    { method: 'POST', path: '/metrics/telemetry' },
    { method: 'GET',  path: '/buildings-metrics' },
    // [ARCH-114] UK reconciliation safety-net — set-diff inventory of
    // uk_request_number values we've stored. Mirror of buildings-metrics:
    // read-only, internal docker network reachable, returns identifiers
    // UK already owns. Spec: docs/audit/2026-05-24-ARCH-114-uk-requests-
    // inventory-spec.md
    { method: 'GET',  path: '/uk-requests-metrics' },
    // [2026-07-23] Buildings sibling of the ARCH-114 inventory: external_id
    // list for UK's building set-diff (anonymous /buildings-metrics strips
    // external_id per P-PENTEST-3). Same x-service-token gate + rate limit.
    { method: 'GET',  path: '/uk-buildings-metrics' },
    // [B-024] Public aggregate layer counts (integers only, no row detail) so
    // anonymous map visitors see honest counts instead of (0) for auth-gated
    // layers. Mounted at /map-layer-counts below.
    { method: 'GET',  path: '/map-layer-counts' },
    { method: 'GET',  path: '/' },
    { method: 'POST', path: '/webhooks/uk/building' },
    { method: 'POST', path: '/webhooks/uk/request' },
    // [1A-FU2-C-L2] /csp-report is mounted at line 85, BEFORE the
    // default-deny middleware below — so this PUBLIC_ROUTES entry was
    // redundant. Removed to avoid confusing future maintainers about
    // which mount is load-bearing.
];

const isPublicRoute = (method, path) => {
    // Normalize trailing slash: /buildings-metrics/ → /buildings-metrics
    const normalizedPath = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
    return PUBLIC_ROUTES.some(r =>
        r.method === method && normalizedPath === r.path
    );
};

router.use((req, res, next) => {
    if (isPublicRoute(req.method, req.path)) {
        return next();
    }
    authenticateJWT(req, res, next);
});

// [SEC-23] CSRF Origin/Referer guard for cookie-authenticated mutations.
// Runs after the default-deny gate; self-skips non-mutation, non-cookie
// (Bearer/webhook/telemetry) requests — see middleware for the policy.
router.use(csrfOriginGuard);

// [S-PERIM-4] Журнал мутаций аутентифицированных пользователей — после
// default-deny (req.user известен) и CSRF-guard (отбитые им не пишем).
router.use(mutationAudit);

/**
 * @swagger
 * /:
 *   get:
 *     summary: Информация об API
 *     description: Возвращает имя и статус API (версия не раскрывается)
 *     responses:
 *       200:
 *         description: Информация об API
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 name:
 *                   type: string
 *                 status:
 *                   type: string
 */
// [M-16] Корневой маршрут API — публичный, без auth (PUBLIC_ROUTES). Больше не
// перечисляет все эндпоинты (включая /api/admin и /api-docs): это была карта
// поверхности API, отдаваемая любому анонимному вызывающему без надобности.
// [аудит #12] По той же причине убрана версия приложения: анониму она нужна
// только для подбора уязвимостей под конкретный релиз.
router.get('/', (req, res) => {
    res.json({
        name: 'InfraSafe Habitat IQ API',
        status: 'healthy'
    });
});

// Маршруты API
router.use('/auth', authRoutes);
router.use('/buildings', buildingRoutes);
router.use('/controllers', controllerRoutes);
router.use('/transformers', transformerRoutes);
router.use('/lines', lineRoutes);
router.use('/cold-water-sources', waterSourceRoutes);
router.use('/heat-sources', heatSourceRoutes);
router.use('/water-lines', waterLineRoutes);
router.use('/water-suppliers', waterSupplierRoutes);
router.use('/metrics', metricRoutes);
router.use('/buildings-metrics', buildingMetricsRoutes);
router.use('/uk-requests-metrics', ukRequestsMetricsRoutes);
router.use('/uk-buildings-metrics', ukBuildingsMetricsRoutes);
router.use('/map-layer-counts', mapLayerCountsRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/alerts', alertRoutes);
router.use('/admin', adminRoutes);
router.use('/power-analytics', powerAnalyticsRoutes);
router.use('/webhooks/uk', webhookRoutes);
router.use('/integration', integrationRoutes);

// Обработка 404 для API
router.use((req, res, next) => {
    next(createError(`Route ${req.originalUrl} not found`, 404));
});

module.exports = router;