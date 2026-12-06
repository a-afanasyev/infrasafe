const express = require('express');
const router = express.Router();
const coldWaterSourceController = require('../controllers/coldWaterSourceController');
const { applyCrudRateLimit } = require('../middleware/rateLimiter');
const { isAdmin } = require('../middleware/auth');
const { validateStringIdParam, validateColdWaterSourceCreate, validateColdWaterSourceUpdate } = require('../middleware/validators');

/**
 * @swagger
 * components:
 *   schemas:
 *     WaterSource:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         name:
 *           type: string
 *         address:
 *           type: string
 *         latitude:
 *           type: number
 *         longitude:
 *           type: number
 *         source_type:
 *           type: string
 *           enum: [pumping_station, well, reservoir]
 *         capacity_m3_per_hour:
 *           type: number
 *         operating_pressure_bar:
 *           type: number
 *         installation_date:
 *           type: string
 *           format: date
 *         status:
 *           type: string
 *           enum: [active, inactive, maintenance]
 *         maintenance_contact:
 *           type: string
 *         notes:
 *           type: string
 */

/**
 * @swagger
 * /api/cold-water-sources:
 *   get:
 *     summary: Получить список источников холодной воды
 *     tags: [Water Sources]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           default: id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *     responses:
 *       200:
 *         description: Список источников воды
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/WaterSource'
 *                 pagination:
 *                   type: object
 */
router.get('/', coldWaterSourceController.getAll);

/**
 * @swagger
 * /api/cold-water-sources/{id}:
 *   get:
 *     summary: Получить источник воды по ID
 *     tags: [Water Sources]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Данные источника воды
 *       404:
 *         description: Источник не найден
 */
router.get('/:id', validateStringIdParam('id'), coldWaterSourceController.getById);

/**
 * @swagger
 * /api/cold-water-sources:
 *   post:
 *     summary: Создать новый источник воды
 *     tags: [Water Sources]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WaterSource'
 *     responses:
 *       201:
 *         description: Источник воды создан
 *       400:
 *         description: Ошибка валидации
 */
// [R2-02] Infrastructure writes require admin (API_AUTH_MATRIX.md JWT→JWT+Admin). GET stays any-auth.
// [AR-10, доработка] Схема тела стоит здесь, а не только на `/api/admin/*`:
// админка создаёт эти сущности именно через этот маршрут — проверено в браузере,
// где трансформатор с именем `<script>…` создавался с кодом 201.
router.post('/', applyCrudRateLimit, isAdmin, validateColdWaterSourceCreate, coldWaterSourceController.create);

/**
 * @swagger
 * /api/cold-water-sources/{id}:
 *   put:
 *     summary: Обновить источник воды
 *     tags: [Water Sources]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/WaterSource'
 *     responses:
 *       200:
 *         description: Источник воды обновлен
 *       404:
 *         description: Источник не найден
 */
router.put('/:id', applyCrudRateLimit, isAdmin, validateStringIdParam('id'), validateColdWaterSourceUpdate, coldWaterSourceController.update);

/**
 * @swagger
 * /api/cold-water-sources/{id}:
 *   delete:
 *     summary: Удалить источник воды
 *     tags: [Water Sources]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Источник воды удален
 *       404:
 *         description: Источник не найден
 */
router.delete('/:id', applyCrudRateLimit, isAdmin, validateStringIdParam('id'), coldWaterSourceController.remove);

module.exports = router;
