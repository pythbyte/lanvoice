# Security and reliability review

Reviewed on 2026-12-05 against the current working tree. This is a source-level review of the eight reported concerns, not a penetration test. Severity reflects likely impact in the documented LAN use case; several findings are reliability issues rather than security vulnerabilities.

| # | Severity | File | Lines | Finding | Confidence |
|---|----------|------|-------|---------|------------|
| 1 | 🟡 MEDIUM | `src-tauri/src/files.rs`, `src/core/controller.ts` | `files.rs:136-160`; `controller.ts:270-280,539-545` | A peer-provided file-offer URL is fetched after the user clicks Download, without host restrictions, an explicit timeout, or a size cap. This can make the app request an unintended LAN destination and consume local resources; the user must initiate the download and the response is saved locally. | 9/10 |
| 2 | 🟡 MEDIUM | `src-tauri/src/net.rs`, `src/core/controller.ts` | `net.rs:68-100,121-124,142-143`; `controller.ts:325-354,384-400` | Connection lifecycle events are not tied to a session identity. A late connection completion or stale `net-closed` event can interfere with a newer session. Reliability/state-management issue; no access-control impact established. | 8/10 |
| 3 | ⚪ LOW | `src/core/rtc.ts` | `86-93,139-158,180-215` | Failed remote-description setup can leave `settingRemoteAnswer` set; ICE restart has no explicit retry guard; `replaceTrack()` rejections are not handled. These can impair negotiation or track updates, but an inevitable restart loop is not established. | 9/10 |
| 4 | ⚪ LOW | `src/core/controller.ts`, `src/core/media.ts` | `controller.ts:432-480,560-585`; `media.ts:25-28,45-48,61-63` | Concurrent camera/screen toggles can acquire overlapping streams. There is no `devicechange` handler; camera and screen do have `onended` handling. The input-device fallback retries with the default device for `OverconstrainedError`, which can silently select a different microphone. Reliability and user-feedback issue. | 8/10 |
| 5 | 🟡 MEDIUM | `crates/server/src/lib.rs`, `src-tauri/src/net.rs` | `server/src/lib.rs:24,130,156,201-212`; `net.rs:98-104` | Per-peer/server and client outbound queues are unbounded; there is no post-authentication heartbeat or idle timeout, and no explicit WebSocket message/peer caps in the reviewed paths. Slow or idle peers can retain resources. Availability/resource-exhaustion risk; initial Hello has a 10-second timeout. | 8/10 |
| 6 | 🟡 MEDIUM | `src-tauri/src/files.rs`, `src-tauri/src/state.rs`, `crates/server/src/lib.rs` | `files.rs:40-47,90-101`; `state.rs:9,17-21`; `server/src/lib.rs:303-307` | Shared-file bearer URLs have no expiry or revocation and remain in the app-lifetime token map. Anyone who obtains a URL can fetch that file while the app is running; offers are sent to same-channel peers and transport is HTTP. | 9/10 |
| 7 | 🟠 HIGH | `src-tauri/src/net.rs`, `crates/server/src/lib.rs` | `net.rs:31,83-94`; `server/src/lib.rs:130-142` | Hosted signaling uses `ws://` and sends the room password in the Hello message; failed password attempts are not rate-limited. A network observer can read the password, and repeated guesses are not throttled. | 9/10 |
| 8 | ⚪ LOW | `src/ui/App.svelte`, `src/ui/Room.svelte`, `src/ui/Settings.svelte`, `src/theme/theme.css` | `App.svelte:31-35`; `Room.svelte:25`; `Settings.svelte:124-128`; `theme.css:15-16,52` | Fixed-width layout and the 440px settings modal can overflow the configured minimum window width; the room's central column becomes narrow. Usability/layout issue, not a security vulnerability. | 8/10 |

## Suggested order

1. Protect signaling credentials and traffic with an authenticated encrypted transport; add password-attempt throttling.
2. Constrain downloads to expected file-share endpoints, and enforce request timeouts and maximum sizes. Use a temporary file and verify it before replacing the destination.
3. Add expiry/revocation for file tokens and encrypt file transfer.
4. Correlate lifecycle events to a session generation; make teardown idempotent.
5. Bound queues and add heartbeat/idle/resource limits. Address RTC and device lifecycle races, then responsive layout.

The transport and download findings merit the earliest attention. The queue issue is primarily an availability concern, and the remaining items are mostly reliability or usability issues.
