# KAMBERG WMS — інструкція запуску

## Що в папці
- `public/index.html` — увесь сайт (меню, прийом товару, адмінка)
- `public/logo.png` — ваш логотип (йде на наклейки)
- `functions/api/[[path]].js` — сервер (API)
- `schema.sql` — таблиці бази даних

Папки `public` і `functions` не перейменовуйте і не переносьте.

## Крок 1. GitHub
1. github.com → **New repository** → назва `kamberg-wms` → **Create**.
2. **uploading an existing file** → перетягніть **вміст папки** (public, functions, schema.sql, README.md) → **Commit changes**.
3. Перевірте, що `functions` і `public` лежать у корені репозиторію.

## Крок 2. База даних (D1)
1. dash.cloudflare.com → **Storage & Databases → D1 SQL Database → Create** → назва `kamberg-wms-db`.
2. Відкрийте базу → **Console** → вставте весь вміст `schema.sql` → **Execute**.

## Крок 3. Сайт (Pages)
1. **Workers & Pages → Create → Pages → Connect to Git** → оберіть репозиторій.
2. Framework: **None**. Build command: **порожньо**. Build output directory: **`public`**. → **Save and Deploy**.

## Крок 4. Підключити базу і PIN
Проєкт Pages → **Settings**:
1. **Bindings → Add → D1 database**: Variable name **`DB`** (саме так, великими), база `kamberg-wms-db`.
2. **Variables and Secrets → Add**: `ADMIN_PIN` = ваш PIN (Secret).
3. **Deployments → Retry deployment** (щоб налаштування застосувались).

Сайт працює за адресою `https://назва.pages.dev`. Камера працює, бо це HTTPS.

## Перший запуск
1. Меню → **Адмінка** → PIN.
2. Додайте **товари**, **склади** (🖨 надрукуйте штрихкод складу), **накладну** (товар + кількість).
3. **Прийом товару → Маркування** → накладна → «шт в коробці» → **Друк**.
4. **Палети → Нова палета** (друк) → скан палета/коробка по черзі → **Закрити** → **Відправити на склад** (скан складу) → друкується наклейка.
5. **Інформація** → скан будь-якого штрихкоду.

## Друк наклейок
Розмір за замовчуванням 100×60 мм. Змінити: у `index.html` рядки `.lb{width:100mm;height:60mm` і `@page{size:100mm 60mm`. У вікні друку виберіть свій принтер і поставте масштаб 100%.

## Правила
- Коди: коробка `B0000001`, палета `P000001`, склад `W-КОД`.
- Якщо на палеті вже є один товар, інший система не пропускає. Це один рядок у `[[path]].js` (`'На палеті вже інший товар'`).
- Товар не знайдено в накладній — його додає відповідальний у Адмінці.
