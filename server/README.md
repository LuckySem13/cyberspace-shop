# Сервер заказов CYBERSPACE (Cloudflare Worker)

Бесплатно: до 100 000 запросов в день. Ключи хранятся только в Cloudflare, на сайте их нет.

## 1. Создать Worker
1. Зайдите на https://dash.cloudflare.com (зарегистрируйтесь, если нет аккаунта).
2. **Workers & Pages → Create → Create Worker**, имя: `cyberspace-orders` → **Deploy**.
3. **Edit code** → удалите весь пример → вставьте содержимое файла `server/worker.js` из этого репозитория → **Deploy**.

## 2. Хранилище заказов
1. **Storage & Databases → KV → Create**, имя: `cyberspace-orders`.
2. Вернитесь в Worker → **Settings → Bindings → Add → KV namespace**: Variable name `ORDERS`, namespace `cyberspace-orders` → **Deploy**.

## 3. Настройки (Settings → Variables and Secrets)
| Имя | Тип | Значение |
|---|---|---|
| `BOT_TOKEN` | Secret | токен бота от @BotFather |
| `ADMIN_IDS` | Text | ваш Telegram ID (несколько — через запятую) |
| `SHOP_URL` | Text | `https://luckysem13.github.io/cyberspace-shop/` |
| `CALLMEBOT_PHONE` | Text | (необязательно) ваш номер WhatsApp, только цифры |
| `CALLMEBOT_KEY` | Secret | (необязательно) ключ CallMeBot |

Нажмите **Deploy**.

## 4. Запуск
Откройте в браузере `https://cyberspace-orders.<ваш-поддомен>.workers.dev/setup`.
Должны быть зелёные галочки, а бот пришлёт вам «Сервер заказов подключён».
Пришлите адрес Worker (без ключей) — его нужно вписать в магазин (`CONFIG.api`).

## WhatsApp-уведомления (по желанию)
Откройте https://www.callmebot.com/blog/free-api-whatsapp-messages/ , добавьте указанный там номер бота в контакты и отправьте ему в WhatsApp `I allow callmebot to send me messages` — придёт ключ (apikey). Впишите его в `CALLMEBOT_KEY`.
