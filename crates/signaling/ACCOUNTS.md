# Аккаунты, аватарки, автообновление — заготовки

Статус: groundwork в `auth.rs` / `update.rs` + протокол в `lib.rs`.
Ничего из этого не обязательно для работы текущего сигналинга: без
`AUTH_DB_PATH` маршруты `/auth/*` отвечают 503, без `LATEST_VERSION`
уведомления об обновлении не отправляются.

## Регистрация и глобальный userID

Хранилище: один SQLite-файл (WAL), путь задаётся `AUTH_DB_PATH`
(на сервере — в volume, бэкапить файлом/`sqlite3 .backup`, бэкап уводить
с VPS). Таблицы — в `auth.rs` (`SCHEMA`):

- `users`: `user_id` (UUIDv4-идентификатор, **глобальный**), `username`
  (unique, nocase), `email` (unique, nocase), `password_hash` (Argon2id
  PHC-строка), `display_name`, `about`, `avatar_hash`, `avatar_mime`,
  `avatar_size`, `created_at`, `updated_at`.
- `sessions`: `token_hash` = SHA-256 от токена, `user_id`, сроки жизни.
  Сам токен клиенту выдаётся один раз при register/login.

Эндпоинты (JSON):

| Метод | Путь | Тело / заголовок | Ответ |
|---|---|---|---|
| POST | `/auth/register` | `{username, email, password, display_name?}` | 201 `{token, user}` |
| POST | `/auth/login` | `{login (username\|email), password}` | `{token, user}` |
| POST | `/auth/logout` | `Authorization: Bearer …` | `{status}` |
| GET | `/auth/me` | `Authorization: Bearer …` | свой профиль (с email) |
| PATCH | `/auth/me` | bearer + `{display_name?, about?, avatar_hash?, avatar_mime?, avatar_size?}` | свой профиль |
| GET | `/auth/users/:user_id` | — | публичный профиль (без email) |

Правила: username 3–32 символа `[a-z0-9_]`, пароль ≥10 символов,
ошибка логина одна и та же для «нет пользователя» и «неверный пароль».

Связь с сигналингом: клиент может прислать `account_user_id` +
`account_token` в host/join или отдельный `presence`-сообщение.
Сервер **проверяет токен по БД** и только тогда помечает пользователя
online (presence). Клиентское значение само по себе не доверяется:
`peer_id` остаётся эфемерным идентификатором соединения, глобальный
`user_id` — то, что резолвится из токена. Старый локальный `clientId`
привязывается к аккаунту при загрузке истории: `controller.ts` один
раз перекладывает авторов и сообщения с legacy-ключа на `user_id`
(`remapLegacyAuthor`/`remapLegacyChatItems` в `history.ts`), а
`stage.ts` так же переименовывает окна при загрузке лейаута; дальше
источником истины становится `user_id`.

Хеширование паролей идёт в `spawn_blocking`, на `/auth/register` и
`/auth/login` — отдельный per-IP лимитер (`AUTH_RATE_PER_MIN`,
по умолчанию 20/мин), отсутствующий пользователь верифицируется по
dummy-хешу против timing-enumeration. Явный JSON `null` в PATCH
тройки аватарки означает «очистить» (кастомный десериализатор
`Option<Option<T>>` в `auth.rs`).

TODO до прода: access+refresh токены с ротацией вместо одного
30-дневного; подтверждение email и сброс пароля; токен в Tauri-side
storage вместо localStorage.

## Аватарки: сервер хранит только метаданные

Байты аватарки живут на машине владельца (data-URL как сейчас,
≤55–60 КБ, 128×128 WebP/JPEG). В БД — только тройка
`avatar_hash` (SHA-256 от строки data-URL, hex), `avatar_mime`,
`avatar_size`. Хеш — это и есть адрес содержимого: клиент, получив
байты, пересчитывает хеш и сверяет, подделка/битые данные отбрасываются.

Откуда зритель берёт **чужую** аватарку:

1. **В одной комнате — уже работает сегодня.** Room-server в Hello/
   PeerInfo раздаёт полный data-URL всем участникам, клиенты кэшируют
   его локально по стабильному id (история автора в `history.ts`).
2. **В разных комнатах / в профиле — через сигналинг (эта заготовка).**
   - Заявитель (logged-in, presence или host/join с аккаунтом) шлёт
     `{"type":"avatar_fetch","target_user_id":…,"avatar_hash":…}`.
   - Сигналинг смотрит presence-реестр (`online`) и форвардит владельцу
     `{"type":"avatar_request","from_user_id":…,"avatar_hash":…}`.
     Владелец **онлайн** отвечает, **офлайн** — заявитель получает
     `avatar_missing` и показывает заглушку (инициалы), повтор — позже.
   - Владелец режет свой data-URL на чанки ≤12 КБ и шлёт
     `avatar_chunk {to_user_id, avatar_hash, seq, chunks, data}`;
     сигналинг только пересылает чанки между двумя сокетами,
     **ничего не сохраняя**. Заявитель собирает по `seq`, проверяет
     SHA-256 и кладёт в локальный кеш по `user_id + avatar_hash`.
   - Любой клиент, у которого байты уже есть в кеше, отдаёт их так же
     (epidemic-кэш): после presence он объявляет `avatar_have
     {user_id, avatar_hash}` (и снимает `avatar_have_not` при смене
     аватарки), сервер держит in-memory реестр «сокет → что держит»
     (`holders`) и адресует fetch сначала объявившему себя владельцу,
     затем любому держателю, и только потом просто presence-сокету
     владельца (старые клиенты без объявлений). Держатель подтверждает
     байты локально (своя аватарка или кеш по хешу), заявитель — SHA-256
     после сборки: подменить картинку держатель не может.
3. **Прямой путь (реализован поверх релея):** заявитель шлёт
   `avatar_direct {to_user_id, session_id, avatar_hash}`; сигналинг
   знакомит его с лучшим держателем/владельцем так же, как fetch, и
   форвардит `avatar_direct_request`, а дальше только
   `avatar_signal`-payload'ы (offer/answer/ICE с `kind`) между их
   presence-сокетами, помечая отправителя сам. Одноразовая пара
   `RTCPeerConnection` + DataChannel `avatar` везёт data-URL напрямую,
   сервер байтов не видит. Любой сбой (ICE без TURN, таймаут 12 с,
   офлайн) — клиент откатывается на чанковый релей из пункта 2,
   поэтому релей остаётся обязательным фолбэком.

Клиент: `src/core/account.ts` — REST-клиент аккаунта, хелпер
`avatarHashOf` (SHA-256 data-URL), локальный кеш аватарки с проверкой
хеша и сборка входящих чанков `acceptAvatarChunk` (TTL на висящие
сборки). В `signaling.ts`: ответчик на `avatar_request` (host/guest
сокеты; отдаёт свою аватарку или epidemic-кеш, при несовпадении хеша
отвечает `avatar_missing`), объявления `avatar_have` при входе в
комнату и после каждой успешной загрузки, прямой WebRTC-транспорт
(`startDirectResponder`/`handleAvatarSignal`/`fetchAvatarDirect`) и
`fetchRemoteAvatar` — заявитель по уже открытому сигналинг-сокету
host/join (presence там регистрируется при входе в комнату): сначала
прямой канал, при неудаче чанковый релей, с дедупликацией
параллельных запросов. Контроллер вызывает его (с троттлом 5 мин на
автора), когда участник или исторический автор пришёл без байтов
аватарки. Отдельный standalone presence-сокет не нужен, пока клиент
для загрузки аватарки всегда находится в сигналинг-комнате.

## Автообновление: сервер знает версию, клиент — нет/да

- Оператор деплоит сигналинг с env: `LATEST_VERSION=0.4.0`,
  `MIN_SUPPORTED_VERSION=0.3.0`,
  `DOWNLOAD_URL=https://…` (публичная страница релиза).
- Клиент сообщает свою версию полем `client_version` в host/join/
  presence (старые клиенты поля не шлют — им ничего не прилетает).
- Если версия старше: сервер после `hosted`/`joined`/`presence_ok`
  пушит `{"type":"update_available","latest_version":…,
  "download_url":…,"force": <ниже min_supported>}`.
- Плюс `GET /version` — тот же JSON для поллинга на старте.
- Клиент (`src/core/signaling.ts`): `update_available` пишется в стор
  `appUpdate` (`src/core/state.ts`). TODO: баннер/тост в UI и
  `force`-режим (не пускать в комнаты до обновления), источник версии
  из Tauri `getVersion()` вместо константы `APP_VERSION`.

## Включение на сервере (когда дойдут руки)

```env
AUTH_DB_PATH=/data/lanvoice-auth.db
LATEST_VERSION=0.4.0
MIN_SUPPORTED_VERSION=0.3.0
DOWNLOAD_URL=https://lanvoice.run.place/download
```

`AUTH_DB_PATH` — в volume compose вместе с Caddy; остальное — обычные
env сервиса сигналинга. Без этих переменных поведение бай-в-байт
как раньше.
