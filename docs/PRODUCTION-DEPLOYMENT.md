# 🚀 Инструкция по обновлению контейнеров на Production сервере

> ⚠️ **ОБНОВЛЕНО SEC-14/15 (PR #99, 2026-06-07): immutable app + extracted static.**
> Канонический деплой теперь — **`./update-production.sh`** (только `docker-compose.unified.yml`).
> App — immutable-образ: нет `.:/app` bind-mount, `npm start` (не nodemon), `--omit=dev`.
> **Бэкенд-изменения требуют пересборки образа** (`docker compose -f docker-compose.unified.yml build app`),
> `git pull` сам по себе бэкенд-код больше НЕ обновляет. Frontend `public/dist` **извлекается из образа**
> через `scripts/rebuild-frontend.sh prepare|publish|verify|restore` (staging в `.deploy/`), а НЕ
> пересобирается через bind-mount. `docker-compose.prod.yml` **удалён (AUD-022, 2026-06-13)** —
> прод и локаль идут через `docker-compose.unified.yml`. Команды ниже с `docker-compose.prod.yml` /
> `up -d` устарели; следуйте `update-production.sh`.

## ⚠️ Разовый шаг выкатки N-02: пересоздать postgres в том же окне

С N-02 боевой compose поднимает чистый том из `database/init`, а корневой
`database.sql` удалён; оверлей profk больше не подменяет init. Запущенный
контейнер postgres создан из прежней конфигурации и **монтирует прежний файл**
(`./database.sql` на площадке без оверлея, `./.deploy/profk-initdb.sql` на
profk). Пока он работает, ничего не происходит, но:

- после `git pull` (или `update-production.sh`) на площадке без оверлея файла
  `database.sql` больше нет, и **следующий старт контейнера** — ребут хоста,
  обновление docker, падение с `restart: unless-stopped` — **отказывает**
  («not a directory»), а dockerd создаёт на месте файла пустой каталог
  `database.sql/` (на Linux — с владельцем root). Воспроизведено;
- Check D (`scripts/compose-drift-check.sh`, Step 5b деплоя) на **обеих**
  площадках помечает `postgres`: `CONFIG DRIFT` (хэш конфигурации изменился), а
  на площадке без оверлея ещё и `BIND SOURCE MISSING`.

Поэтому в **то же окно**, что и выкатка, после бэкапа штатным заданием:

```bash
docker compose <-f как у деплоя площадки> up -d --no-deps postgres
```

На непустом томе initdb не запускается — схема и данные не меняются; цена —
перезапуск БД на несколько секунд (приложение переподключится). После этого
Check D по `postgres` чист. На profk **не удалять** `.deploy/profk-initdb.sql`,
пока postgres не пересоздан: до этого его монтирует работающий контейнер. Если
каталог `database.sql/` всё же появился — пересоздать postgres и удалить пустой
каталог (`sudo rmdir database.sql`).

## ⚠️ ВАЖНО: Безопасное обновление

**НЕ УДАЛЯЙТЕ контейнер базы данных** - в нем содержатся рабочие данные!

## 📋 Шаги для обновления

### 1. Подключение к серверу

```bash
# Подключитесь к серверу по SSH
ssh user@your-server-ip

# Перейдите в директорию проекта
cd /path/to/infrasafe
```

### 2. Обновление кода

#### Вариант A: Если используется Git

```bash
# Сохраните текущие изменения (если есть)
git stash

# Получите последние изменения
git pull origin main

# Или из конкретной ветки
git pull origin production
```

#### Вариант B: Если код копируется вручную

```bash
# Скопируйте обновленные файлы на сервер
# Используйте scp, rsync или другой метод
```

### 3. Проверка конфигурации

```bash
# Убедитесь, что файл .env.prod существует и настроен
ls -la .env.prod

# Проверьте docker-compose файл
cat docker-compose.unified.yml
```

### 4. Остановка контейнеров (БЕЗ удаления)

```bash
# Остановите только frontend и app контейнеры
# НЕ останавливайте postgres, если не нужно обновлять БД
docker-compose -f docker-compose.prod.yml stop frontend app

# Или если используете unified:
docker-compose -f docker-compose.unified.yml stop frontend app nginx
```

### 5. Пересборка образов

```bash
# Пересоберите образы с новым кодом (без кеша для гарантии обновления)
docker-compose -f docker-compose.prod.yml build --no-cache frontend app

# Или для unified:
docker-compose -f docker-compose.unified.yml build --no-cache frontend app
```

### 6. Запуск обновленных контейнеров

```bash
# Запустите контейнеры
docker-compose -f docker-compose.prod.yml up -d frontend app

# Или для unified:
docker-compose -f docker-compose.unified.yml up -d frontend app nginx
```

#### REQUIRED для unified-деплоя (B-027): пересборка + проверка frontend-бандлов

> Только для `docker-compose.unified.yml`. Bind-mount `.:/app` затеняет запечённый в образ
> `public/dist`, а `public/dist` в `.gitignore` — поэтому бандл нужно пересобрать в контейнере и
> проверить, что nginx реально отдаёт свежий код, **после каждого `up -d`**. (В prod.yml-деплое app
> собран через `Dockerfile.prod` без esbuild — там этот шаг неприменим.)

```bash
bash scripts/rebuild-frontend.sh
# exit 0 = все бандлы собраны и verified live; 1 = бандл НЕ доехал (СТОП, не идти в smoke); 2 = precondition
```

### 7. Проверка статуса

```bash
# Проверьте статус всех контейнеров
docker-compose -f docker-compose.prod.yml ps

# Проверьте логи на ошибки
docker-compose -f docker-compose.prod.yml logs --tail=50 frontend
docker-compose -f docker-compose.prod.yml logs --tail=50 app

# Проверьте healthcheck
docker-compose -f docker-compose.prod.yml ps
```

### 8. Проверка работоспособности

```bash
# Проверьте доступность API
curl http://localhost:3000/api/

# Проверьте фронтенд
curl http://localhost:8080/

# Проверьте версию в ответе API
curl http://localhost:3000/api/ | grep version
```

## 🔄 Полная пересборка (если нужно)

Если нужно полностью пересобрать все контейнеры:

```bash
# Остановите все контейнеры (кроме postgres)
docker-compose -f docker-compose.prod.yml stop frontend app

# Удалите старые образы (опционально)
docker-compose -f docker-compose.prod.yml rm -f frontend app

# Пересоберите и запустите
docker-compose -f docker-compose.prod.yml up -d --build --force-recreate frontend app
```

## 🛡️ Безопасное обновление базы данных

Если нужно обновить только схему БД (миграции):

```bash
# НЕ пересобирайте контейнер postgres
# Вместо этого выполните миграции внутри контейнера

# Подключитесь к контейнеру БД
docker exec -it infrasafe-postgres-1 psql -U postgres -d infrasafe

# Или выполните миграции через app контейнер
docker exec -it infrasafe-app-1 node scripts/run-migrations.js
```

## 📝 Быстрая команда для обновления

Создайте скрипт `update-production.sh`:

```bash
#!/bin/bash
set -e

echo "🔄 Обновление InfraSafe на production..."

# Переходим в директорию проекта
cd /path/to/infrasafe

# Обновляем код (если используется Git)
if [ -d .git ]; then
    echo "📥 Получение обновлений из Git..."
    git pull origin main
fi

# Останавливаем контейнеры (кроме postgres)
echo "⏸️  Остановка контейнеров..."
docker-compose -f docker-compose.prod.yml stop frontend app

# Пересобираем образы
echo "🔨 Пересборка образов..."
docker-compose -f docker-compose.prod.yml build --no-cache frontend app

# Запускаем контейнеры
echo "🚀 Запуск обновленных контейнеров..."
docker-compose -f docker-compose.prod.yml up -d frontend app

# Проверяем статус
echo "✅ Проверка статуса..."
sleep 5
docker-compose -f docker-compose.prod.yml ps

echo "✨ Обновление завершено!"
```

Сделайте скрипт исполняемым:

```bash
chmod +x update-production.sh
```

Запуск:

```bash
./update-production.sh
```

## 🔍 Откат изменений (если что-то пошло не так)

```bash
# Остановите новые контейнеры
docker-compose -f docker-compose.prod.yml stop frontend app

# Вернитесь к предыдущей версии кода
git checkout HEAD~1  # или конкретный коммит

# Пересоберите и запустите
docker-compose -f docker-compose.prod.yml up -d --build frontend app
```

## 📊 Мониторинг после обновления

```bash
# Следите за логами в реальном времени
docker-compose -f docker-compose.prod.yml logs -f frontend app

# Проверьте использование ресурсов
docker stats

# Проверьте healthcheck статус
docker-compose -f docker-compose.prod.yml ps
```

## ⚠️ Чек-лист перед обновлением

- [ ] Создана резервная копия базы данных
- [ ] Проверены изменения в коде
- [ ] Обновлен файл .env.prod (если нужно)
- [ ] Проверена доступность сервера
- [ ] Уведомлены пользователи о возможном кратковременном простое
- [ ] Выбрано время для обновления (минимум нагрузки)

## 🆘 Решение проблем

### Контейнер не запускается

```bash
# Проверьте логи
docker-compose -f docker-compose.prod.yml logs frontend
docker-compose -f docker-compose.prod.yml logs app

# Проверьте конфигурацию
docker-compose -f docker-compose.prod.yml config
```

### Проблемы с базой данных

```bash
# НЕ пересобирайте postgres контейнер
# Проверьте подключение
docker exec -it infrasafe-postgres-1 psql -U postgres -d infrasafe -c "SELECT 1;"
```

### Проблемы с сетью

```bash
# Проверьте сеть Docker
docker network ls
docker network inspect infrasafe-network
```

## 📞 Контакты для поддержки

При возникновении проблем проверьте:
1. Логи контейнеров
2. Статус healthcheck
3. Доступность портов
4. Конфигурацию .env.prod

















