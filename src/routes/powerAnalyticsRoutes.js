const express = require('express');
const router = express.Router();
const powerAnalyticsController = require('../controllers/powerAnalyticsController');
// [R2-16] non-numeric :buildingId/:transformerId → 400, а не pg-500.
const { validateIntParam } = require('../middleware/validators');

/**
 * @swagger
 * /api/power-analytics/buildings:
 *   get:
 *     summary: Получить потребляемую мощность всех зданий
 *     tags: [Power Analytics]
 *     responses:
 *       200:
 *         description: Список зданий с детализацией мощности по фазам
 */
router.get('/buildings', powerAnalyticsController.getBuildingsPower);

/**
 * @swagger
 * /api/power-analytics/buildings/{buildingId}:
 *   get:
 *     summary: Получить мощность конкретного здания
 *     tags: [Power Analytics]
 *     parameters:
 *       - in: path
 *         name: buildingId
 *         required: true
 *         schema:
 *           type: integer
 */
router.get('/buildings/:buildingId', validateIntParam('buildingId'), powerAnalyticsController.getBuildingPower);

/**
 * @swagger
 * /api/power-analytics/transformers:
 *   get:
 *     summary: Получить загрузку всех трансформаторов
 *     tags: [Power Analytics]
 *     responses:
 *       200:
 *         description: Список трансформаторов с загрузкой по фазам
 */
router.get('/transformers', powerAnalyticsController.getTransformersPower);

/**
 * @swagger
 * /api/power-analytics/transformers/{transformerId}:
 *   get:
 *     summary: Получить загрузку конкретного трансформатора
 *     tags: [Power Analytics]
 *     parameters:
 *       - in: path
 *         name: transformerId
 *         required: true
 *         schema:
 *           type: string
 */
router.get('/transformers/:transformerId', validateIntParam('transformerId'), powerAnalyticsController.getTransformerPower);

// [DE-1] GET /phase-imbalance удалён (аудит 2026-08-03). Роут возвращал
// захардкоженный `{success:true, data:[], count:0}` — реализации в сервисе не
// было ни строки, и ответ читался как «дисбаланса нет» вместо «не реализовано».
// Потребителей не было (ни фронт, ни тесты, ни bash-смоки). Если анализ
// дисбаланса фаз понадобится — заводить вместе с реализацией в
// powerAnalyticsService, а не заглушкой.

module.exports = router;
