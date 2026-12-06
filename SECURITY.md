# Security notes

Risk tier: **High**. The plugin uses outbound network, connector credentials and `desktop.control`.

## Why this plugin exists

The original `pi.agents-anywhere` 1.0.3 is no longer maintained. It calls the retired `/connector/v2/rpc` endpoint, which returns 403 on Agent Server 2.2.0. Its default host `api.agents-anywhere.com` has no DNS record. It calls non-existent `pi.storage` and `pi.bus` APIs and crashes on load. This plugin is a new independent implementation under a new ID. It does not modify or fork the original.

## Capability and data-flow matrix

| Capability | Source entry | Data read | Destination | Permission | User action | Bounds | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Connector authentication | `onLoad`, `anywhere.saveConfig` | `connectorId`, `connectorToken`, `serverUrl` from plugin settings | `POST /api/v2/connector/auth` on the configured server | declared in `net.domains` | user pastes a CLI command or fills the form | 15 s timeout; 401 and non-200 handled | no extra persistence beyond settings |
| WebSocket tunnel | `onLoad`, reconnect timer | access token from the auth response | `wss://HOST/api/v2/connector/ws` | declared in `net.domains` | automatic after configuration | 20 s heartbeat; 5 s reconnect; masked client frames | `onUnload` closes socket and clears timers |
| Session ingest | `session.discover` RPC | local session list from `pi.desktop.invoke` | `POST /api/v2/connector/ingest` | `desktop.control` | triggered by a backend request after the user pairs a device | limit 100; 15 s timeout | none |
| Remote session actions | `session.create`, `session.send_message`, `session.interrupt` RPC | `sessionId`, `content` from the backend | local `session/collaboration/*` operations | `desktop.control` | backend request after user pairing | host permission checks apply | none |
| Plugin settings | `anywhere.saveConfig` | four config fields | local plugin settings via `pi.plugin.setSettings` | plugin-private | user clicks Save | no filesystem writes | settings persist until uninstall |

`ui.view` and `ui.panel` render the same isolated HTML. The plugin does not use filesystem access, clipboard, shell, native binaries, agent tools or prompt injection.

## Credentials

`connectorToken` stays in local plugin settings. Logs never print the token or the access token. The access token lives in memory only for the connection lifetime. No credentials are bundled in the package.

## Trust boundaries

- Network destinations come from user configuration and are declared in `net.domains`.
- Backend RPC messages are treated as data. `JSON.parse` results go to an explicit method whitelist. Unknown methods return a safe empty result.
- The WebSocket frame decoder bounds lengths and handles fragmentation, ping, pong and close. Client frames are masked.
- No `eval`, no dynamic `require`, no remote code loading, no startup hooks beyond `onLoad`.

## Negative paths

- Invalid credentials return 401 and produce a log entry; the 5 s reconnect timer is the only retry.
- Auth non-200 or a missing access token stops the connection attempt.
- A WebSocket 403 or close triggers reconnect only when the plugin is not stopped.
- `pi.desktop.invoke` failure returns null and does not throw into the RPC handler.
- An unknown panel channel throws; an unknown RPC method returns a safe default.
- `onUnload` clears the heartbeat and reconnect timers and closes the socket.
- A local mock end-to-end test covers authentication, upgrade, three RPC responses, session bridge, disconnect and unload. Tests use only temporary fixtures and never touch a real workspace, account or credential.

## Dependency provenance

No third-party runtime dependencies. `ws-client.js` uses Node built-in `https`, `http`, `crypto` and `url`. `main.js` uses only the host `pi` object. All files are authored locally. The package contains no minified or generated blobs, no symlinks and no native binaries.
