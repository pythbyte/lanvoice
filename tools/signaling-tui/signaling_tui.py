#!/usr/bin/env python3
"""LanVoice signaling server debug TUI.

Polls the signaling server's `/stats` endpoint and shows live counters
(rooms, guests, probes, WebSocket connections), the room list and
per-IP connection counts.

    python signaling_tui.py [--url https://lanvoice.run.place] [--token SECRET]
    python signaling_tui.py --once [--json]

The basic `/stats` counters are public (like `/health`). The detailed
view (every room incl. private codes, per-IP connections) requires the
server to be deployed with `ADMIN_TOKEN` set (see docker-compose.yml);
pass the same secret `--token` / env `LANVOICE_SIGNALING_TOKEN`.

Keys (TUI): q quit, r refresh now, d toggle detail, +/- poll interval.
Requires: textual (`pip install textual`). Everything else is stdlib.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime

DEFAULT_URL = "https://lanvoice.run.place"
USER_AGENT = "lanvoice-signaling-tui/1.0"


def normalize_base(url: str) -> str:
    url = url.strip().rstrip("/")
    if url.startswith("ws://"):
        url = "http://" + url[5:]
    elif url.startswith("wss://"):
        url = "https://" + url[6:]
    if url.endswith("/signal"):
        url = url[: -len("/signal")]
    return url.rstrip("/")


def http_get_json(url: str, token: str | None, timeout: float = 6.0) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 (operator's own server)
        return json.loads(resp.read().decode("utf-8"))


def fetch_snapshot(base: str, token: str | None, detail: bool) -> tuple[dict | None, str | None]:
    """Returns (merged stats dict, error text). Detail failures keep basic data."""
    try:
        basic = http_get_json(f"{base}/stats", None)
    except Exception as e:  # noqa: BLE001 - surfaced in the TUI
        return None, f"{type(e).__name__}: {e}"
    if not detail or not token:
        basic["detail"] = False
        return basic, None
    try:
        detailed = http_get_json(f"{base}/stats?detail=1", token)
        basic["connections_per_ip"] = detailed.get("connections_per_ip", [])
        basic["rooms_detail"] = detailed.get("rooms_detail", [])
        basic["detail"] = bool(detailed.get("detail"))
        return basic, None
    except urllib.error.HTTPError as e:
        return basic, f"detail denied (HTTP {e.code}) — check ADMIN_TOKEN"
    except Exception as e:  # noqa: BLE001
        return basic, f"detail fetch failed: {type(e).__name__}: {e}"


def fmt_uptime(secs: object) -> str:
    try:
        total = int(secs)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return "?"
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    mins, secs_left = divmod(rem, 60)
    parts = []
    if days:
        parts.append(f"{days}d")
    if hours or days:
        parts.append(f"{hours}h")
    parts.append(f"{mins}m")
    parts.append(f"{secs_left}s")
    return " ".join(parts)


def print_once(base: str, token: str | None, detail: bool, as_json: bool) -> int:
    data, err = fetch_snapshot(base, token, detail)
    if data is None:
        print(f"ERROR: cannot reach signaling server at {base}\n{err}", file=sys.stderr)
        return 1
    if as_json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    print(f"Signaling server: {base}")
    print(
        f"  rooms={data.get('rooms')} public={data.get('public_rooms')} "
        f"guests={data.get('guests')} probes={data.get('probes')} "
        f"connections={data.get('connections')} uptime={fmt_uptime(data.get('uptime_secs'))}"
    )
    print(
        f"  app latest={data.get('latest_version') or '-'} "
        f"min_supported={data.get('min_supported_version') or '-'} detail={data.get('detail')}"
    )
    if err:
        print(f"  warning: {err}")
    rooms = data.get("rooms_detail") or []
    if rooms:
        print("\nRooms:")
        for r in rooms:
            print(
                f"  {r.get('code')} pub={r.get('public')} guests={r.get('guests')} "
                f"probes={r.get('probes')} peers={r.get('peers_reported')} "
                f"host_ip={r.get('host_ip')} idle={r.get('idle_secs')}s "
                f"name={r.get('name')!r} ver={r.get('version') or '-'}"
            )
    per_ip = data.get("connections_per_ip") or []
    if per_ip:
        print("\nConnections per IP:")
        for row in per_ip:
            print(f"  {row.get('ip')}: {row.get('connections')}")
    return 0


# --------------------------------------------------------------------------
# TUI
# --------------------------------------------------------------------------

try:
    from textual.app import App, ComposeResult
    from textual.binding import Binding
    from textual.widgets import DataTable, Footer, Static

    _TEXTUAL_OK = True
except ImportError:  # pragma: no cover - handled in main()
    _TEXTUAL_OK = False

    class _Stub:  # minimal stand-ins so the class below still defines
        def __init__(self, *args, **kwargs):
            pass

    App = _Stub  # type: ignore[assignment,misc]
    ComposeResult = object  # type: ignore[assignment]
    DataTable = Static = Footer = _Stub  # type: ignore[assignment]

    def Binding(*args, **kwargs):  # noqa: N802 - stub
        return None


class SignalingTui(App):  # type: ignore[valid-type,misc]
    CSS = """
    Screen { layout: vertical; }
    #header { height: 1; background: $primary; color: $text; padding: 0 1; }
    #counters { height: 3; padding: 0 1; border-bottom: solid $primary-darken-2; }
    #rooms { height: 2fr; }
    #conns { height: 1fr; }
    """

    BINDINGS = [
        Binding("q", "quit", "Quit"),
        Binding("r", "refresh_now", "Refresh"),
        Binding("d", "toggle_detail", "Detail on/off"),
        Binding("+", "faster", "Poll faster"),
        Binding("-", "slower", "Poll slower"),
    ]

    def __init__(self, base: str, token: str | None, interval: float = 2.0) -> None:
        super().__init__()
        self.base = base
        self.token = token
        self.interval = max(1.0, float(interval))
        self.detail = bool(token)
        self._refreshing = False
        self._last: dict | None = None

    def compose(self) -> ComposeResult:
        yield Static("connecting…", id="header")
        yield Static("", id="counters")
        yield DataTable(id="rooms", cursor_type="row")
        yield DataTable(id="conns", cursor_type="row")
        yield Footer()

    def on_mount(self) -> None:
        rooms = self.query_one("#rooms", DataTable)
        rooms.add_columns(
            "Code", "Public", "Name", "Guests", "Probes",
            "Peers", "Country", "Version", "Host IP", "Idle",
        )
        conns = self.query_one("#conns", DataTable)
        conns.add_columns("IP", "Connections")
        self.set_interval(self.interval, self._poll)
        self._poll()

    # -- actions ------------------------------------------------------
    def action_refresh_now(self) -> None:
        self._poll()

    def action_toggle_detail(self) -> None:
        self.detail = not self.detail
        self._poll()

    def action_faster(self) -> None:
        self.interval = max(1.0, self.interval - 1.0)
        self._poll()

    def action_slower(self) -> None:
        self.interval = min(30.0, self.interval + 1.0)
        self._poll()

    # -- polling --------------------------------------------------------
    def _poll(self) -> None:
        if self._refreshing:
            return
        self._refreshing = True
        self.run_worker(self._fetch, thread=True, exclusive=True)

    async def _fetch(self) -> None:
        base, token, detail = self.base, self.token, self.detail
        data, err = await asyncio.to_thread(fetch_snapshot, base, token, detail)
        self._refreshing = False
        if data is not None:
            self._last = data
        self._render(data, err)

    def _render(self, data: dict | None, err: str | None) -> None:
        now = datetime.now().strftime("%H:%M:%S")
        header = self.query_one("#header", Static)
        counters = self.query_one("#counters", Static)
        if data is None:
            header.update(f"✗ {self.base} — {err or 'unreachable'}")
            counters.update("no data yet…")
            return
        status = "ok" if not err else f"warning: {err}"
        header.update(
            f"● {self.base}  [{status}]  updated {now}  "
            f"poll {self.interval:.0f}s  detail={'on' if data.get('detail') else 'off'}"
        )
        counters.update(
            f"Rooms: [b]{data.get('rooms')}[/b]   Public: {data.get('public_rooms')}   "
            f"Guests: [b]{data.get('guests')}[/b]   Probes: {data.get('probes')}   "
            f"WS connections: [b]{data.get('connections')}[/b]   "
            f"Uptime: {fmt_uptime(data.get('uptime_secs'))}   "
            f"App latest/min: {data.get('latest_version') or '-'} / {data.get('min_supported_version') or '-'}"
        )
        rooms_table = self.query_one("#rooms", DataTable)
        rooms_table.clear()
        for r in data.get("rooms_detail") or []:
            rooms_table.add_row(
                str(r.get("code")), "yes" if r.get("public") else "—",
                str(r.get("name") or ""), str(r.get("guests")), str(r.get("probes")),
                str(r.get("peers_reported")), str(r.get("country_code") or "—"),
                str(r.get("version") or "—"), str(r.get("host_ip")),
                f"{r.get('idle_secs')}s", key=str(r.get("code")),
            )
        if not data.get("rooms_detail"):
            hint = "(no rooms)" if data.get("detail") else "(detail off — press d / set token)"
            rooms_table.add_row(hint, "", "", "", "", "", "", "", "", "")
        conns_table = self.query_one("#conns", DataTable)
        conns_table.clear()
        for row in data.get("connections_per_ip") or []:
            conns_table.add_row(str(row.get("ip")), str(row.get("connections")))
        if not data.get("connections_per_ip"):
            hint = "(none)" if data.get("detail") else "(set ADMIN_TOKEN + --token for per-IP)"
            conns_table.add_row(hint, "")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LanVoice signaling server debug TUI")
    parser.add_argument("--url", default=os.environ.get("LANVOICE_SIGNALING_URL", DEFAULT_URL),
                        help=f"signaling base URL (default {DEFAULT_URL})")
    parser.add_argument("--token", default=os.environ.get("LANVOICE_SIGNALING_TOKEN"),
                        help="ADMIN_TOKEN for detailed /stats (or env LANVOICE_SIGNALING_TOKEN)")
    parser.add_argument("--interval", type=float, default=2.0, help="poll interval, seconds")
    parser.add_argument("--once", action="store_true", help="print one snapshot and exit")
    parser.add_argument("--json", action="store_true", help="with --once: print raw JSON")
    parser.add_argument("--no-detail", action="store_true", help="basic counters only")
    args = parser.parse_args(argv)
    base = normalize_base(args.url)
    token = args.token or None
    detail = bool(token) and not args.no_detail
    if args.once:
        return print_once(base, token, detail, args.json)
    if not _TEXTUAL_OK:
        print("textual is required for the TUI: pip install textual", file=sys.stderr)
        return 2
    app = SignalingTui(base, token, args.interval)
    if args.no_detail:
        app.detail = False
    app.run()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
