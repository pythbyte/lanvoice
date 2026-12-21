# lanvoice-bridge

Host-side signaling bridge for the headless `lanvoice-server`.

The desktop client publishes a hosted room by registering as a host on
the signaling server (`wss://lanvoice-signaling.fly.dev/signal`) and bridging
each guest's WebRTC DataChannel to the embedded room server over a
local WebSocket (`src/core/signaling.ts`). The standalone server binary
has no such code, so this Node bridge (werift WebRTC) performs the same
host role next to it: it registers with `public: true`, reports the
room name and live peer count from `GET /health`, and forwards
DataChannel text frames to `ws://127.0.0.1:7777/ws`.

Requires Node >= 22 (werift 0.29).

```bash
npm ci
SIGNALING_URL=wss://lanvoice-signaling.fly.dev/signal \
LOCAL_WS_URL=ws://127.0.0.1:7777/ws \
LOCAL_HEALTH_URL=http://127.0.0.1:7777/health \
ROOM_NAME="Almaty LanVoice Public" \
ROOM_PUBLIC=1 \
ROOM_PASSWORD_PROTECTED=0 \
node bridge.mjs
```

`ROOM_PUBLIC=0` registers a code-only (unlisted) room instead.
`ROOM_PASSWORD_PROTECTED=1` only sets the listing flag — the password
itself is configured on `lanvoice-server` (`--password`) and never sent
to signaling. `ROOM_COUNTRY_CODE=XX` sets the flag country shown in
the listing (ISO alpha-2); when unset it is looked up once from
ipapi.co at startup.

Smoke test (joins by code through signaling, expects Welcome + chat
echo through the bridge):

```bash
node guest.mjs wss://lanvoice-signaling.fly.dev/signal <ROOM-CODE>
```

Notes:

- The room code is generated on every (re)registration; a bridge
  restart therefore changes the public code, same as re-hosting from
  the desktop app.
- Guests need a direct ICE path (STUN only by default); hard
  NAT/CGNAT without TURN may fail to connect — same limitation as
  desktop hosting.
