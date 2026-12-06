# 🔧 Настройка Nginx Docker контейнера

## 📁 Расположение конфигурации

Конфигурация Nginx должна находиться в директории `<каталог конфига nginx>/` на хосте.

### Структура:
```
<каталог конфига nginx>/
├── nginx.production.conf  # Основная конфигурация
└── README.md              # Документация
```

## ⚠️ Решение проблемы монтирования

Если возникает ошибка:
```
error mounting "<каталог конфига nginx>/nginx.production.conf" to rootfs
```

### Причины:
1. Файл не существует по указанному пути
2. Docker не может разрешить путь с `~`
3. Неправильные права доступа

### Решения:

#### Вариант 1: Использовать переменную окружения (рекомендуется)
В `docker-compose.unified.yml` используется `${HOME}/nginx-docker/nginx.production.conf`

#### Вариант 2: Использовать абсолютный путь
Если `${HOME}` не работает, замените в `docker-compose.unified.yml`:
```yaml
volumes:
  - <каталог конфига nginx>/nginx.production.conf:/etc/nginx/nginx.conf:ro
```

#### Вариант 3: Проверить существование файла
```bash
# Проверка существования файла
ls -la <каталог конфига nginx>/nginx.production.conf

# Если файл не существует, скопируйте его
cp nginx.production.conf <каталог конфига nginx>/nginx.production.conf

# Проверка прав доступа
chmod 644 <каталог конфига nginx>/nginx.production.conf
```

## 🔍 Диагностика

### Проверка перед запуском:
```bash
# 1. Проверить существование файла
test -f <каталог конфига nginx>/nginx.production.conf && echo "OK" || echo "Файл не найден"

# 2. Проверить права доступа
ls -l <каталог конфига nginx>/nginx.production.conf

# 3. Проверить синтаксис конфигурации
docker run --rm -v <каталог конфига nginx>/nginx.production.conf:/etc/nginx/nginx.conf:ro nginx:alpine nginx -t
```

## 🚀 Запуск

После настройки:
```bash
docker compose -f docker-compose.unified.yml up -d nginx
```

## 📝 Примечания

- На сервере путь может отличаться от локального
- Убедитесь, что файл существует на сервере перед запуском
- Используйте абсолютные пути для production окружения

