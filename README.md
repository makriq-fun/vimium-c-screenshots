# Vimium C Screenshots

Форк [Vimium C](https://github.com/gdh1995/vimium-c) с нативными клавиатурными скриншотами элементов, всей страницы и видимой области прямо в буфер обмена.

- Сохраняет 100% оригинальный визуал, темы, `userDefinedCss`, раскладки и логику `LinkHints` Vimium C.
- Не отправляет изображения в сеть — всё сшивается локально в браузере.
- Работает в **Firefox / Zen Browser (MV2)** и **Chromium / Chrome (MV3)**.
- Лицензия: [Apache License 2.0](LICENSE.txt) (см. [NOTICE](NOTICE)).

## Команды и клавиши по умолчанию

Клавиши встроены в стандартное `y*`-семейство копирования Vimium C (рядом с `yy`, `yf`, `yi`, `yv`) без конфликтов с остальными биндами и без задержек:

| Клавиши | Команда | Действие |
| --- | --- | --- |
| `ys` | `LinkHints.activateScreenshot` (алиас: `screenShotElement`) | Показать родные хинты Vimium C для блоков/элементов и сразу скопировать выбранный элемент в буфер обмена |
| `yS` | `screenShotFullPage` | Скопировать скриншот всей страницы (вертикальная и горизонтальная сшивка) |
| `yV` | `screenShotViewport` | Скопировать скриншот текущей видимой области |

Во время захвата длинной страницы можно нажать `Esc` для отмены. Команды работают даже если фокус находится внутри `iframe` (перенаправляются в верхний документ).

### Переназначение

Обычные команды Vimium C — переназначаются в настройках как любые другие:

```
map ss LinkHints.activateScreenshot
map sa screenShotFullPage
map sv screenShotViewport
```

`LinkHints.activateScreenshot` поддерживает все стандартные опции `LinkHints` (`match="..."`, `exclude="..."`, `c="..."`, `useFilter`, `hideHUD`, `then="..."`).

## Особенности реализации

- **Родной `LinkHints` (`HintMode.SCREENSHOT`)** — использует `front/vimium-c.css`, тёмную тему, `userDefinedCss`, префикс-фри коды, `Backspace`, `Space`/`Tab` для переключения перекрывающихся меток, `ignoreKeyboardLayout` и `mapKey`.
- **Умная обрезка и сшивка** — элементы внутри контейнеров с `overflow: hidden/auto/scroll` обрезаются по видимым границам контейнера по каждой оси отдельно (а не падают с ошибкой); временно отключаются скроллбары, `scroll-snap-type`, CSS-анимации и переходы, а фиксированные/sticky шапки скрываются на последующих кадрах.
- **Штатный протокол и буфер обмена Vimium C** — запросы идут через родной порт (`kFgReq.screenshot`), в Firefox/Zen копирование идёт напрямую через `browser.clipboard.setImageData`, в Chrome MV3 — через штатный `tee`-фрейм расширения (работает на HTTP и сайтах со строгим CSP без выдачи прав буфера самому сайту).

## Сборка

Требования: Node.js 20+, npm, `zip`.

```bash
npm ci

# Firefox / Zen Browser (MV2)
npm run mv2-ff        # результат: dist/ и *.zip

# Chromium / Chrome (MV3)
npm run chrome        # результат: dist/ и *.zip
```

## Установка в Firefox / Zen Browser

- **Временно (для проверки):** распакуйте `vimium_c-*-firefox-*.zip`, откройте `about:debugging#/runtime/this-firefox` → «Load Temporary Add-on…» → выберите `manifest.json`.
- **Постоянно:** подпишите сборку в Mozilla Add-ons (`unlisted`) через workflow **Sign Firefox package (AMO, manual)** (потребуются секреты `WEB_EXT_API_KEY` и `WEB_EXT_API_SECRET`) и установите полученный `.xpi` через `about:addons`.

## Тесты

```bash
npm run test:geometry   # unit-тесты планирования тайлов
npm run tsc             # проверка типов TypeScript
```

Браузерные E2E-тесты запускаются автоматически в GitHub Actions ([.github/workflows/ci.yml](.github/workflows/ci.yml)) на настоящих Chromium (MV3, со строгим CSP и без выдачи прав буфера веб-странице) и Firefox Developer Edition (MV2).
