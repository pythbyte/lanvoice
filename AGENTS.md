# LanVoice — памятка для ИИ-агентов

Голос, камера, демонстрация экрана и файлы по LAN/P2P. Tauri 2 + Rust (сервер/протокол/клиент-обвязка) + WebRTC в WebView2, фронтенд Svelte 5 + TypeScript. Интерфейс и большинство комментариев — на русском, имена в коде — английские.

## Команды

```powershell
npm run check          # svelte-check (типы фронтенда) — гонять после каждой правки UI/TS
npm run build          # vite build
cargo test -p protocol -p server   # Rust-тесты протокола и сервера
npm run tauri dev      # полный запуск приложения
npm run bindings       # перегенерация TS-bindings (см. «Протокол» ниже)
```

Фронтенд-юнит-тестов нет. Rust-тесты: `crates/protocol` (roundtrip/декод старых форматов) и `crates/server`.

## Карта файлов: где что искать

| Задача | Куда смотреть |
|---|---|
| Сообщения сети, вход/выход, реконнект, история, громкости, трансляции | `src/core/controller.ts` — центральный хаб: `handle()` (switch по типам `Message`), `onWelcome`, `beginReconnect`, `toggleCamera/toggleScreen`, `sendChat/sendDirect/sendTyping`, `pollCallStats` (адаптация качества) |
| Состояние UI (сторы) | `src/core/state.ts` — `session/peers/local/chat/transfers/typingPeers/...` |
| Кастомные сторы | `src/core/store.ts` — только `writable` (нет `derived`!); в `.ts` — `.get()/.subscribe()`, в компонентах — авто-подписка `$store` |
| Производные данные сцены (плитки, предложения, видимость сцены) | `src/core/stage.ts` — список пересчитывается подписками на исходные сторы в `recomputeStage()` |
| WebRTC: пиры, треки, трансляции, статистика | `src/core/rtc.ts` (`RtcManager`, `PeerLink`, роли `mic/cam/screen`, `setViewer/setCamViewer`, transceiver-порядок audio,video,video,audio) |
| Аудио: микс, гейт микрофона, громкости, вычитание loopback | `src/core/audio.ts` (два AudioWorklet внутри строк: `LvGate`, `LvLoopbackClean`) |
| Захват устройств (mic/cam/screen) | `src/core/media.ts` (`acquireMic/acquireCamera/acquireScreen`) |
| Настройки (персист в localStorage) | `src/core/settings.ts` — ⚠️ поле добавляется в **трёх** местах: интерфейс `Settings`, `defaults`, явный разбор в `load()`; иначе значение молча теряется |
| Сцена: раскладки, окна, коллизии | `src/ui/Stage.svelte` (режимы), `src/ui/StageWindow.svelte` (drag/resize free-окон), `src/ui/VideoTile.svelte` (плитка), `src/ui/OfferCard.svelte` |
| Чат, лента, печатает, поиск | `src/ui/Chat.svelte`; индикатор печати — стор `typingPeers` в `state.ts`, логика в `controller.ts` (`sendTyping/onTyping`) |
| Панель управления, кнопка трансляции + поповер настроек эфира | `src/ui/ControlBar.svelte` (настроек трансляции в «Настройках» больше нет — вкладка «Трансляция» удалена) |
| Модальные окна | `src/ui/Settings.svelte`, `InviteDialog.svelte`, `ThemeWelcome.svelte`, `FirstRunSetup.svelte` |
| Контекстное меню плитки (стоп-просмотр/громкость) | `src/ui/TileContextMenu.svelte` — общий компонент для всех режимов |
| Темы, масштаб UI | `src/theme/themes.ts`, `src/theme/theme.css`; масштаб = CSS zoom в `src/main.ts` |
| История чата по серверам | `src/core/history.ts` (localStorage, ключ по адресу сервера) |
| Файлы P2P/HTTPS | `src/core/p2pfiles.ts`, `src-tauri/src/files.rs`; IPC-обёртка — `src/core/ipc.ts` |
| Обнаружение серверов в LAN | `src/core/discovery.ts` + `crates/server` |
| P2P-коды комнат | `src/core/signaling.ts`, `crates/signaling` |
| Горячие клавиши | `src/core/hotkeys.ts`, мышь — `src-tauri/src/mouse.rs` |
| Трей, окно, сеть Rust-клиента | `src-tauri/src/tray.rs`, `main.rs`, `net.rs`, `state.rs` |
| Протокол (контракт TS↔Rust) | `crates/protocol/src/lib.rs` — enum `Message`; серверный handler — `crates/server/src/lib.rs` (`handle`/`hub`) |
| Звуки событий, уведомления | `src/core/sounds.ts`, `src/core/notify.ts` |

## Поток данных

```
Rust server (crates/server) ──ws──> src-tauri net ──> ipc.ts dispatch
  └─> controller.handle(env)  (очередь + поколение сессии)
        ├─> сторы state.ts ──> Svelte-компоненты ($store)
        ├─> rtc.ts (WebRTC) ──> onTrack ──> engine.attach (audio) / peers.patch (video streams)
        └─> history.ts (персист чата), ipc (Rust-команды: файлы, трей, хостинг)
```

Поколения сессии (`sessionGeneration/activeGeneration` в контроллере) отбрасывают поздние события мёртвой сессии — при reconnect-логике это критично, не упрощать.

## Протокол: как добавлять сообщения

1. Вариант в `Message` (`crates/protocol/src/lib.rs`), поля-«необязательные» — с `#[serde(default)]`.
2. Обработчик в сервере (`crates/server/src/lib.rs`): сервер всегда сам заполняет `from`, клиентское значение игнорируется. Паттерн для точечной доставки — `Watch`/`Signal`, для канала — `SendChat`.
3. Перегенерация TS-типов **обязательно с env-переменной**, иначе ts-rs пишет не туда:

```powershell
$env:TS_RS_EXPORT_DIR = '../../src/core/bindings'; cargo test -p protocol
```

4. Клиент: `case` в `handle()` контроллера + `post({type: ...})` для отправки.
5. Совместимость: старые клиенты/серверы неизвестный вариант просто игнорируют (кадр не декодится); эфемерные события (как `typing`) можно не персистить.

## Сцена (Stage) — инварианты и грабли

- **Источник правды — `src/core/stage.ts`**, а не компоненты: `stageTiles`, `streamOffers` (с полем `since` — когда эфир начался), `stageVisible`. Чат и сцена читают одно и то же.
- **Сцена не открывается сама:** `stageVisible = есть живые тайлы ИЛИ локальный пользователь нажал «смотреть» (`watching/camWatching`)`. Предложения (offer) сами по себе сцену не открывают — это сознательное поведение. offer-карточки живут внутри уже открытой сцены и в ленте чата.
- **Отправитель шлёт видео только «зрителям»** (`watch`/`watchCam` → `RtcManager.setViewer/setCamViewer`). Живого превью чужой трансляции до подписки быть не может.
- Ключ окна для персиста — **стабильный** `clientId:screen|cam` (`resolveClientId`-логика в контроллере; в stage — свой `stableKey` с фолбэком `peer-<sessionId>` для старых клиентов без clientId). Runtime-ключ `peerId:screen` между сессиями меняется — для хранения не годится.
- Координаты окон free-режима — **доли холста** (0..1), позиция карточки предложения = позиция будущего окна (тот же stableKey).
- Раскладка персистится в `localStorage` ключом `lanvoice.stageLayout.v2` (поля: `mode` — дефолт **free**, `windows`, `snap`, `focusKey`, `toolbarCollapsed`); миграция с v1 — в `loadLayout()`. Сброс приложения (`resetAppToFirstRun`) сносит все `lanvoice.*`.
- Free-режим: drag/resize на Pointer Events + `setPointerCapture` на элементе жеста; движение — `transform`, resize — прямые inline-стили, в стор коммит на `pointerup`. ⚠️ **`<video>` теряет воспроизведение при репарентах в другой родитель** — внутри жеста DOM не двигать.
- ⚠️ **Svelte style-директивы диффятся:** если вручную очистить inline-стиль, который Svelte считает неизменным (`style:width={win.w}` при том же `win.w`), он не восстановится — окно схлопнется. Поэтому на `pointerup` кандидатный прямоугольник пишется в стили **явно**, а не очищается.
- Коллизии (только при включённой привязке `snap`): move — swept-резолв по осям от последней принятой позиции (окно упирается и скользит, не телепортируется за соседа); resize — инкрементный кламп каждой грани от последней принятой позиции с учётом aspect-lock. Уже перекрывающиеся окна (наследие) пропускаются в проверках — их можно растаскивать.
- Размещение новых окон (`ensureWindowPlacements`): кандидаты от рёбер существующих окон, при нехватке места размер уменьшается ступенями (1/0.85/0.7/0.55/0.4), при полной занятости — минимальное перекрытие. Свёрнутое окно занимает только полосу заголовка (34 px, `WINDOW_HEADER_H`).
- Полноэкранный режим — **только сетка/фокус** (focus-layout на корне сцены). В free-режиме входа в fullscreen нет вообще (у `StageWindow` нет пропа `onFullscreen`).
- Тулбар сцены: в free-режиме — абсолютный оверлей в углу (иначе холст начинается под строкой тулбара и окна упираются в «невидимую стену»); сворачивается в одну кнопку, состояние в раскладке.
- Свободные окна лежат в stacking context сцены (`z-index: 0` на `.stage`): их z (счётчик bring-to-front, pinned +10000) не должен пробиваться поверх модалок приложения (у Settings подложка `z-index: 10`).
- Минимизация удалённого окна = отписка (`watch: false`, экономит mesh-трафик); закрытие = отписка + забыть размещение.

## Аудио — грабли

- Ключи плейбэков движка: `peerId` (микрофон) и `` `${peerId}:screen` `` (звук трансляции) — **громкости у ключей независимые**. `effective(key)`/`applyKey(key)` обязаны смотреть именно ключ, а не владельца: `owner()` срезает суффикс `:screen` и используется только для группировки при мьютах. Мьют человека (`localMuted/forcedMuted`) применяется **только к микрофонному ключу**.
- UI: ползунок громкости на плитке камеры **не показываем нигде** (у камеры нет своего звука; громкость голоса человека — в его персональном контекстном меню). Для screen-тайлов объём — `setScreenVolume` (ключ `:screen`).
- Loopback-clean (`LvLoopbackClean` в `audio.ts`): вычитает собственный микс приложения из системного захвата трансляции. Телеметрия — `console.debug('[loopback-clean]', ...)` каждые ~2 с (lag/corr/gains/RMS); фолбэк на сырой трек логируется `console.warn` в контроллере. Акустическое эхо через микрофон шарящего (динамики без наушников) этот механизм не покрывает — отдельный путь, `echoCancellation` по умолчанию выключен.
- Ворклет-классы живут строками в `audio.ts`; тестируются извлечением класса в Node с заглушками `AudioWorkletProcessor/sampleRate` (синтетические задержки/внешний звук — рабочий способ проверки оценщика без звонка).

## Чат

- Лента = merge `chat` + `transfers` + **`streamOffers` как элементы-`offer`** (позиция по `since`), сортировка по `ts`. Offer-элемент — не сообщение: он не персистится, исчезает по завершении эфира/подписке.
- Печатает: отправка — `sendTyping` (троттлинг 2 с/контекст), приём — `typingPeers` со ключами `peerId` (канал) и `dm:peerId` (ЛС), TTL 4 с таймерами в контроллере; приход сообщения от автора и его выход чистят индикатор.
- Свои сообщения узнаются по стабильному `clientId`, а не только по session id (история переживает переподключения).

## Разное, о чём легко забыть

- `getDisplayMedia`-пикер WebView2 **неустраним** из JS (системный UI Chromium, source-id передать нельзя). Настройки эфира живут в поповере над кнопкой трансляции (`ControlBar.svelte`), оттуда — системный пикер.
- Глобальный `contextmenu` в вебе подавлен в `main.ts` (кроме полей ввода) — свои меню вешать через `oncontextmenu` с `preventDefault`.
- ⚠️ Оба окна (основное и overlay) делят один CSS-бандл, а `:global()` в Svelte не скоупится: правило прозрачности в `Overlay.svelte` обязано быть гейчено классом `overlay-window` на `<html>` (ставит `main.ts` только для окна overlay). Без гейта `html,body,#app{background:transparent!important}` убивало все per-theme фоны `body` в главном окне (сцена/экран подключения показывали сплошной цвет канваса).
- Стек z-index (корневой контекст): Settings backdrop 10, ThemeWelcome 40, ContextMenu/дебаг 50, InviteDialog 110, ImageMessage/P2pDebug 120, TileContextMenu 100000 (внутри сцены — ограничен её stacking context).
- Шелл — PowerShell: пути в кавычках, `cargo` может ждать file lock, если запущен `tauri dev`.
- В корне лежит неотслеживаемый `lanvoice-p2p-files.patch` — чужой/служебный файл, не трогать без просьбы. `dist/` руками не редактировать.
- Юнит-тестов на фронте нет: верификация = `npm run check` + `npm run build` (+ `cargo test` для Rust). Живой звонок двумя клиентами тестами не покрывается — логика треков/громкости проверяется чтением кода и симуляцией ворклетов.
