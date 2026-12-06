-- Migration 051 — одноразовый ключ подключения 2FA (S-AUTH-6)
--
-- Что было не так
-- ---------------
-- Администратор без настроенной 2FA (сразу после create-admin или reset-2fa)
-- на входе по паролю получает temp-токен, а с ним — /auth/setup-2fa и
-- /auth/confirm-2fa. Кто первым предъявил пароль, тот и привязывал СВОЙ
-- аутентификатор: знания пароля хватало, чтобы занять второй фактор раньше
-- владельца.
--
-- Что делает миграция
-- -------------------
-- Подключение 2FA теперь требует одноразового ключа, который выдаёт CLI на
-- хосте (create-admin, reset-2fa, issue-2fa-enrollment). В базе — только его
-- SHA-256 (hex) и срок действия; сам ключ видит лишь оператор. Ключ гасится
-- (оба столбца → NULL) тем же UPDATE, что включает 2FA.
--
-- Тип изменения: expand-only. Оба столбца nullable; NULL = ключа нет. Образ
-- отката их не замечает (и подключает 2FA по-старому, без ключа).
--
-- Идемпотентна: IF NOT EXISTS. Своего BEGIN/COMMIT нет — транзакцию даёт
-- раннер (Q-31).

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS totp_enrollment_token_hash VARCHAR(64),
    ADD COLUMN IF NOT EXISTS totp_enrollment_expires_at TIMESTAMPTZ;

COMMENT ON COLUMN users.totp_enrollment_token_hash IS
    'Миграция 051 (S-AUTH-6): SHA-256 (hex) одноразового ключа подключения 2FA, выданного CLI. Без него setup-2fa/confirm-2fa отказывают. Гасится при включении 2FA.';
COMMENT ON COLUMN users.totp_enrollment_expires_at IS
    'Миграция 051 (S-AUTH-6): срок действия ключа подключения 2FA (по умолчанию 24 ч от выдачи).';
