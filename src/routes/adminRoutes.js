const express = require('express');
const adminController = require('../controllers/admin');
const { rateLimitStrict } = require('../middleware/rateLimiter');
const { isAdmin } = require('../middleware/auth');
// [R2-16] Общий guard на :id — без него нечисловой id доходит до pg и даёт 500
// вместо 400. Ставится ПОСЛЕ rateLimitStrict (лимитер защищает эндпоинт первым)
// и ПЕРЕД контроллером, как в waterLineRoutes.
const {
    validateIdParam,
    // [N-01] у источников тепла и воды ключ varchar(50), а не целое
    validateStringIdParam,
    // [AR-10] схемная валидация тел — раньше эти пять POST принимали любое тело
    validateTransformerCreate,
    validateLineCreate,
    validateLineUpdate,
    validateTransformerBatchData,
    validateLineBatchData,
    validateWaterLineCreate,
    validateColdWaterSourceCreate,
    validateHeatSourceCreate,
    // [S-INJ-4] POST/PUT-двойники entity-маршрутов — под теми же схемами
    validateBuildingCreate,
    validateBuildingUpdate,
    validateControllerCreate,
    validateTransformerUpdate,
    validateWaterLineUpdate,
    validateColdWaterSourceUpdate,
    validateHeatSourceUpdate,
    // [C-3] один валидатор `ids` на все шесть batch-маршрутов
    validateBatchIds,
} = require('../middleware/validators');

const router = express.Router();

// Protect ALL admin routes: require valid JWT + admin role
router.use(isAdmin);

/**
 * @swagger
 * components:
 *   schemas:
 *     AdminBuildingsList:
 *       type: object
 *       properties:
 *         data:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/Building'
 *         pagination:
 *           type: object
 *           properties:
 *             total:
 *               type: integer
 *             page:
 *               type: integer
 *             limit:
 *               type: integer
 *             totalPages:
 *               type: integer
 *             hasNext:
 *               type: boolean
 *             hasPrev:
 *               type: boolean
 *         performance:
 *           type: object
 *           properties:
 *             queryTime:
 *               type: number
 *             cacheHit:
 *               type: boolean
 */

/**
 * @swagger
 * /admin/buildings:
 *   get:
 *     summary: Получить здания для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 50
 *           maximum: 200
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [building_id, name, town, region, management_company]
 *           default: building_id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Поиск по названию, адресу, городу
 *       - in: query
 *         name: town
 *         schema:
 *           type: string
 *         description: Фильтр по городу
 *       - in: query
 *         name: region
 *         schema:
 *           type: string
 *         description: Фильтр по региону
 *       - in: query
 *         name: management_company
 *         schema:
 *           type: string
 *         description: Фильтр по управляющей компании
 *       - in: query
 *         name: fields
 *         schema:
 *           type: string
 *         description: Выборочные поля (через запятую)
 *       - in: query
 *         name: include_stats
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Включить статистику по контроллерам
 *     responses:
 *       200:
 *         description: Список зданий с метаданными
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AdminBuildingsList'
 */
router.get('/buildings', adminController.getOptimizedBuildings);

// CRUD операции для зданий
router.post('/buildings', rateLimitStrict, validateBuildingCreate, adminController.createBuilding);
router.get('/buildings/:id', validateIdParam, adminController.getBuildingById);
router.put('/buildings/:id', rateLimitStrict, validateIdParam, validateBuildingUpdate, adminController.updateBuilding);
router.delete('/buildings/:id', rateLimitStrict, validateIdParam, adminController.deleteBuilding);

/**
 * @swagger
 * /admin/buildings/batch:
 *   post:
 *     summary: Массовые операции с зданиями
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, update, export]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               data:
 *                 type: object
 *                 description: Данные для операции update
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/buildings/batch', rateLimitStrict, validateBatchIds, adminController.batchBuildingsOperation);

/**
 * @swagger
 * /admin/controllers:
 *   get:
 *     summary: Получить контроллеры для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 50
 *           maximum: 200
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [controller_id, serial_number, vendor, model, status, building_id]
 *           default: controller_id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Поиск по серийному номеру, модели, производителю
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [online, offline, maintenance]
 *         description: Фильтр по статусу
 *       - in: query
 *         name: vendor
 *         schema:
 *           type: string
 *         description: Фильтр по производителю
 *       - in: query
 *         name: building_id
 *         schema:
 *           type: integer
 *         description: Фильтр по зданию
 *       - in: query
 *         name: include_building
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Включить данные здания
 *       - in: query
 *         name: include_metrics
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Включить последние метрики
 *     responses:
 *       200:
 *         description: Список контроллеров с метаданными
 */
router.get('/controllers', adminController.getOptimizedControllers);

// CRUD операции для контроллеров
router.post('/controllers', rateLimitStrict, validateControllerCreate, adminController.createController);
router.get('/controllers/:id', validateIdParam, adminController.getControllerById);
router.put('/controllers/:id', rateLimitStrict, validateIdParam, validateControllerCreate, adminController.updateController);
router.delete('/controllers/:id', rateLimitStrict, validateIdParam, adminController.deleteController);

/**
 * @swagger
 * /admin/controllers/batch:
 *   post:
 *     summary: Массовые операции с контроллерами
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, update_status, restart, export]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/controllers/batch', rateLimitStrict, validateBatchIds, adminController.batchControllersOperation);

/**
 * @swagger
 * /admin/metrics:
 *   get:
 *     summary: Получить метрики для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 100
 *           maximum: 500
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [timestamp, controller_id, metric_id]
 *           default: timestamp
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: desc
 *       - in: query
 *         name: controller_id
 *         schema:
 *           type: integer
 *         description: Фильтр по контроллеру
 *       - in: query
 *         name: building_id
 *         schema:
 *           type: integer
 *         description: Фильтр по зданию
 *       - in: query
 *         name: date_from
 *         schema:
 *           type: string
 *           format: date
 *         description: Дата начала периода
 *       - in: query
 *         name: date_to
 *         schema:
 *           type: string
 *           format: date
 *         description: Дата окончания периода
 *       - in: query
 *         name: fields
 *         schema:
 *           type: string
 *         description: Выборочные поля метрик
 *       - in: query
 *         name: aggregation
 *         schema:
 *           type: string
 *           enum: [hour, day, none]
 *           default: none
 *         description: Агрегация данных
 *     responses:
 *       200:
 *         description: Список метрик с метаданными
 */
router.get('/metrics', adminController.getOptimizedMetrics);

// CRUD операции для метрик
// NOTE: PUT intentionally absent — metricService has no update path
// (metrics are append-only telemetry; the prior admin route was dead code).
router.post('/metrics', rateLimitStrict, adminController.createMetric);
router.get('/metrics/:id', validateIdParam, adminController.getMetricById);
router.delete('/metrics/:id', rateLimitStrict, validateIdParam, adminController.deleteMetric);

/**
 * @swagger
 * /admin/metrics/batch:
 *   post:
 *     summary: Массовые операции с метриками
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, cleanup_old, export]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               criteria:
 *                 type: object
 *                 properties:
 *                   older_than_days:
 *                     type: integer
 *                   controller_ids:
 *                     type: array
 *                     items:
 *                       type: integer
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/metrics/batch', rateLimitStrict, validateBatchIds, adminController.batchMetricsOperation);

// Phase 9.3 (YAGNI-007/008): /admin/search (globalSearch stub) and
// /admin/export (exportData stub returning 501) removed. Per-entity
// list endpoints already provide search and filter capabilities.

/**
 * @swagger
 * /admin/stats:
 *   get:
 *     summary: Статистика для дашборда админки
 *     tags: [Admin]
 *     responses:
 *       200:
 *         description: Общая статистика системы
 */
router.get('/stats', adminController.getAdminStats);

/**
 * @swagger
 * /admin/transformers:
 *   get:
 *     summary: Получить трансформаторы для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 50
 *           maximum: 200
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [transformer_id, name, power_kva, voltage_kv]
 *           default: transformer_id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Поиск по названию
 *       - in: query
 *         name: power_min
 *         schema:
 *           type: number
 *         description: Минимальная мощность (кВА)
 *       - in: query
 *         name: power_max
 *         schema:
 *           type: number
 *         description: Максимальная мощность (кВА)
 *       - in: query
 *         name: voltage_kv
 *         schema:
 *           type: number
 *         description: Фильтр по напряжению (кВ)
 *     responses:
 *       200:
 *         description: Список трансформаторов с метаданными
 *   post:
 *     summary: Создать новый трансформатор
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - power_kva
 *               - voltage_kv
 *             properties:
 *               name:
 *                 type: string
 *               power_kva:
 *                 type: number
 *               voltage_kv:
 *                 type: number
 *     responses:
 *       201:
 *         description: Трансформатор создан
 */
router.get('/transformers', adminController.getOptimizedTransformers);
router.post('/transformers', rateLimitStrict, validateTransformerCreate, adminController.createTransformer);

/**
 * @swagger
 * /admin/transformers/{id}:
 *   get:
 *     summary: Получить трансформатор по ID
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Данные трансформатора
 *       404:
 *         description: Трансформатор не найден
 *   put:
 *     summary: Обновить трансформатор
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               power_kva:
 *                 type: number
 *               voltage_kv:
 *                 type: number
 *               location:
 *                 type: string
 *               latitude:
 *                 type: number
 *               longitude:
 *                 type: number
 *               manufacturer:
 *                 type: string
 *               model:
 *                 type: string
 *               status:
 *                 type: string
 *               installation_date:
 *                 type: string
 *                 format: date
 *     responses:
 *       200:
 *         description: Трансформатор обновлен
 *   delete:
 *     summary: Удалить трансформатор
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Трансформатор удален
 */
router.get('/transformers/:id', validateIdParam, adminController.getTransformerById);
router.put('/transformers/:id', rateLimitStrict, validateIdParam, validateTransformerUpdate, adminController.updateTransformer);
router.delete('/transformers/:id', rateLimitStrict, validateIdParam, adminController.deleteTransformer);

/**
 * @swagger
 * /admin/transformers/batch:
 *   post:
 *     summary: Массовые операции с трансформаторами
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, update_voltage, update_power, export]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/transformers/batch', rateLimitStrict, validateBatchIds, validateTransformerBatchData, adminController.batchTransformersOperation);

/**
 * @swagger
 * /admin/lines:
 *   get:
 *     summary: Получить линии электропередач для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 50
 *           maximum: 200
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [line_id, name, voltage_kv, length_km, transformer_id]
 *           default: line_id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Поиск по названию
 *       - in: query
 *         name: voltage_min
 *         schema:
 *           type: number
 *         description: Минимальное напряжение (кВ)
 *       - in: query
 *         name: voltage_max
 *         schema:
 *           type: number
 *         description: Максимальное напряжение (кВ)
 *       - in: query
 *         name: length_min
 *         schema:
 *           type: number
 *         description: Минимальная длина (км)
 *       - in: query
 *         name: length_max
 *         schema:
 *           type: number
 *         description: Максимальная длина (км)
 *       - in: query
 *         name: transformer_id
 *         schema:
 *           type: integer
 *         description: Фильтр по трансформатору
 *     responses:
 *       200:
 *         description: Список линий с метаданными
 *   post:
 *     summary: Создать новую линию электропередач
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - voltage_kv
 *               - length_km
 *             properties:
 *               name:
 *                 type: string
 *               voltage_kv:
 *                 type: number
 *               length_km:
 *                 type: number
 *               transformer_id:
 *                 type: integer
 *     responses:
 *       201:
 *         description: Линия создана
 */
router.get('/lines', adminController.getOptimizedLines);
router.post('/lines', rateLimitStrict, validateLineCreate, adminController.createLine);

/**
 * @swagger
 * /admin/lines/{id}:
 *   get:
 *     summary: Получить линию по ID
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Данные линии
 *       404:
 *         description: Линия не найдена
 *   put:
 *     summary: Обновить линию
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               voltage_kv:
 *                 type: number
 *               length_km:
 *                 type: number
 *               transformer_id:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Линия обновлена
 *   delete:
 *     summary: Удалить линию
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Линия удалена
 */
router.get('/lines/:id', validateIdParam, adminController.getLineById);
router.put('/lines/:id', rateLimitStrict, validateIdParam, validateLineUpdate, adminController.updateLine);
router.delete('/lines/:id', rateLimitStrict, validateIdParam, adminController.deleteLine);

/**
 * @swagger
 * /admin/lines/batch:
 *   post:
 *     summary: Массовые операции с линиями
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, update_voltage]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/lines/batch', rateLimitStrict, validateBatchIds, validateLineBatchData, adminController.batchLinesOperation);

/**
 * @swagger
 * /admin/water-lines:
 *   get:
 *     summary: Получить линии водоснабжения для админки (оптимизированный)
 *     tags: [Admin]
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
 *           default: 50
 *           maximum: 200
 *       - in: query
 *         name: sort
 *         schema:
 *           type: string
 *           enum: [line_id, name, diameter_mm, pressure_bar, status]
 *           default: line_id
 *       - in: query
 *         name: order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Поиск по названию
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *           enum: [ХВС, ГВС]
 *         description: Фильтр по типу (ХВС/ГВС)
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, maintenance, inactive]
 *         description: Фильтр по статусу
 *       - in: query
 *         name: material
 *         schema:
 *           type: string
 *         description: Фильтр по материалу
 *       - in: query
 *         name: diameter_min
 *         schema:
 *           type: integer
 *         description: Минимальный диаметр (мм)
 *       - in: query
 *         name: diameter_max
 *         schema:
 *           type: integer
 *         description: Максимальный диаметр (мм)
 *     responses:
 *       200:
 *         description: Список линий водоснабжения с метаданными
 *   post:
 *     summary: Создать новую линию водоснабжения
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - diameter_mm
 *               - material
 *               - pressure_bar
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               diameter_mm:
 *                 type: integer
 *               material:
 *                 type: string
 *               pressure_bar:
 *                 type: number
 *               installation_date:
 *                 type: string
 *                 format: date
 *               status:
 *                 type: string
 *                 enum: [active, maintenance, inactive]
 *     responses:
 *       201:
 *         description: Линия водоснабжения создана
 */
router.get('/water-lines', adminController.getOptimizedWaterLines);
router.post('/water-lines', rateLimitStrict, validateWaterLineCreate, adminController.createWaterLine);

/**
 * @swagger
 * /admin/water-lines/{id}:
 *   get:
 *     summary: Получить линию водоснабжения по ID
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Данные линии водоснабжения
 *       404:
 *         description: Линия не найдена
 *   put:
 *     summary: Обновить линию водоснабжения
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               diameter_mm:
 *                 type: integer
 *               material:
 *                 type: string
 *               pressure_bar:
 *                 type: number
 *               installation_date:
 *                 type: string
 *                 format: date
 *               status:
 *                 type: string
 *                 enum: [active, maintenance, inactive]
 *     responses:
 *       200:
 *         description: Линия водоснабжения обновлена
 *   delete:
 *     summary: Удалить линию водоснабжения
 *     tags: [Admin]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Линия водоснабжения удалена
 */
router.get('/water-lines/:id', validateIdParam, adminController.getWaterLineById);
router.put('/water-lines/:id', rateLimitStrict, validateIdParam, validateWaterLineUpdate, adminController.updateWaterLine);
router.delete('/water-lines/:id', rateLimitStrict, validateIdParam, adminController.deleteWaterLine);

/**
 * @swagger
 * /admin/water-lines/batch:
 *   post:
 *     summary: Массовые операции с линиями водоснабжения
 *     tags: [Admin]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [delete, update_status, set_maintenance, export]
 *               ids:
 *                 type: array
 *                 items:
 *                   type: integer
 *               data:
 *                 type: object
 *     responses:
 *       200:
 *         description: Результат массовой операции
 */
router.post('/water-lines/batch', rateLimitStrict, validateBatchIds, adminController.batchWaterLinesOperation);

// ===============================================
// ИСТОЧНИКИ ХОЛОДНОЙ ВОДЫ
// ===============================================

router.get('/cold-water-sources', adminController.getOptimizedColdWaterSources);
router.post('/cold-water-sources', rateLimitStrict, validateColdWaterSourceCreate, adminController.createColdWaterSource);
router.get('/cold-water-sources/:id', validateStringIdParam(), adminController.getColdWaterSourceById);
router.put('/cold-water-sources/:id', rateLimitStrict, validateStringIdParam(), validateColdWaterSourceUpdate, adminController.updateColdWaterSource);
router.delete('/cold-water-sources/:id', rateLimitStrict, validateStringIdParam(), adminController.deleteColdWaterSource);

// ===============================================
// ИСТОЧНИКИ ТЕПЛА
// ===============================================

router.get('/heat-sources', adminController.getOptimizedHeatSources);
router.post('/heat-sources', rateLimitStrict, validateHeatSourceCreate, adminController.createHeatSource);
router.get('/heat-sources/:id', validateStringIdParam(), adminController.getHeatSourceById);
router.put('/heat-sources/:id', rateLimitStrict, validateStringIdParam(), validateHeatSourceUpdate, adminController.updateHeatSource);
router.delete('/heat-sources/:id', rateLimitStrict, validateStringIdParam(), adminController.deleteHeatSource);

module.exports = router;