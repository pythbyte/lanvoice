# signaling-tui — отладочная панель сигналинг-сервера

TUI, показывающая живую статистику сигналинг-сервера (`crates/signaling`):
число комнат (всего/публичных), гостей, ping-проб, открытых WebSocket-соединений,
аптайм, список комнат и (в detail-режиме) подключения по IP.

## Запуск

```powershell
pip install -r requirements.txt
python signaling_tui.py --url https://lanvoice.run.place --token <ADMIN_TOKEN>
```

Без токена работает базовая сводка (как `/health`). Подробный вид
(все комнаты включая приватные коды, IP подключений) требует, чтобы на сервере
был задан `ADMIN_TOKEN` — см. `docker-compose.yml` (значение читается из `.env`
рядом с compose-файлом). Токен также можно передать через env
`LANVOICE_SIGNALING_TOKEN`.

Разовый снимок без TUI (удобно для скриптов/проверок):

```powershell
python signaling_tui.py --once --token <ADMIN_TOKEN>
python signaling_tui.py --once --json
```

## На самом сервере

`install-server.sh` (запуск от root на хосте сигналинга) ставит копию в
`/opt/signaling-tui` с venv, команду `signaling-tui` в `/usr/local/bin`
(токен читает из `/opt/lanvoice-signaling/.env`) и локальную запись в
`/etc/hosts` — после этого на сервере: `ssh root@<host> signaling-tui`
(или просто `signaling-tui` в серверной сессии).

## Клавиши (TUI)

| Клавиша | Действие |
|---|---|
| `q` | выход |
| `r` | обновить сейчас |
| `d` | вкл/выкл detail |
| `+` / `-` | чаще / реже опрос сервера |

## Эндпоинт

`GET /stats` на signaling-сервере:

- без параметров — публичные счётчики: `rooms`, `public_rooms`, `guests`,
  `probes`, `connections`, `uptime_secs`, `latest_version`, `min_supported_version`;
- `?detail=1` + заголовок `Authorization: Bearer <ADMIN_TOKEN>` (или
  `X-Admin-Token`) — дополнительно `rooms_detail[]` и `connections_per_ip[]`;
  без верного токена — `403`.
