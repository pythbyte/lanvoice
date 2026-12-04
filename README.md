# LanVoice

Голос, камера, демонстрация экрана и передача файлов по локальной сети. Rust + Tauri 2 + WebRTC (в WebView2), фронтенд на TypeScript + Svelte.

## Требования (Windows)

- Rust (stable) и Visual Studio Build Tools с компонентом C++
- Node.js 20+
- WebView2 Runtime (есть в Windows 11, в Windows 10 ставится отдельно)

## Запуск

    npm install
    npm run tauri dev

Сборка установщика:

    npm run tauri build

Отдельный сервер без интерфейса (например, для ПК, который всегда включён):

    cargo run -p server --release -- --port 7777 --password секрет

## Структура

    crates/protocol   типы сообщений, единый контракт клиент/сервер
    crates/server     сигналинг, каналы, чат (lib + headless-бинарь lanvoice-server)
    src-tauri         клиент: сеть, файлы, трей
    src/core          логика без UI: ipc, rtc, audio, media, controller, state
    src/ui            Svelte-компоненты, только отображение
    src/theme         CSS-переменные и базовые стили

Смена дизайна: замена `src/ui` и `src/theme`, `src/core` не трогается.

## Типы протокола

TS-типы в `src/core/bindings` генерируются из Rust. После изменений в `crates/protocol`:

    npm run bindings

## Брандмауэр

При первом запуске Windows спросит про доступ к сети. Разрешите для частной сети: приложению нужны входящие TCP (сервер комнаты, раздача файлов) и UDP (WebRTC).
