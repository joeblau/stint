# Race data and live timing

## Operating the relay

Stint uses the [OpenF1 REST endpoints](https://openf1.org/docs/) for completed races and [OpenF1's MQTT service](https://openf1.org/auth.html) for live timing. The Formula 1 account link opens the external sign-in page. It grants Stint no access to that session. A viewer needs a separate OpenF1 subscription and an unexpired OpenF1 bearer token for live timing. The relay does not accept an F1 password, scrape the login site, or store account credentials.

Run the normal Worker preview after building the app. The standalone Next.js dev server supports historical downloads. WebSocket upgrades and the live SSE endpoint require the Worker wrapper in `workers/worker.ts`. Wrangler binds `LIVE_HUB` and registers the SQLite Durable Object migration. No database tables or stored access tokens are required. When the build uses a versioned CDN, configure the runtime `STINT_DATA_URL` to match `NEXT_PUBLIC_STINT_DATA_URL` exactly. Otherwise the hub verifies the circuit against the track served by the static ASSETS binding.

1. Open the active race's circuit in Stint. Use Settings → Data & Storage → Live timing on HTTPS or localhost.
2. Enter an OpenF1 access token. The same-origin Worker verifies each viewer through an MQTT TLS connection. Only one broker connection subscribes per circuit. Its subscription is restricted to the selected race session. A complete qualifying or race lap is needed to calibrate OpenF1 coordinates against the survey.
3. Adjust the broadcast delay in Settings. Auto follows measured network jitter. The ring stores up to 15 minutes of received positions. It starts filling when the viewer joins, so a long delay initially waits for enough samples.
4. Live position and interval records preserve lapped gaps. The grid, tyre stints, pit stops and results depend on the supplementary topics available from the provider. A late pit record updates its original window on rewind. Official results appear once a winner is published. Undated corrections take effect at the last received position.
5. To replace an expired token, disconnect live timing and reconnect. The service does not retain refresh credentials or send a token in a link. Confirm provider authorization and usage rights before public operation.

## Transport and testing

Use `bun test workers/tests/unit/{live,live-strategy,sync-lifecycle,openf1,openf1-cache}.test.ts` from the repository root. Tests use synthetic subscriptions, the checked-in Monaco trace and the native circuit outlines. They require no service token. Exercise a paid stream separately during an active race to verify real upstream availability, authorization, end-to-end delay and sync on the target devices.

- `GET /stint/api/openf1?endpoint=sessions&session_name=Race&year=2026` discovers sessions. Only allowlisted queries and official team-radio URLs are accepted. The proxy never forwards browser credentials. Non-empty historical session responses may be cached for 24 hours. The local cache expires responses 24 hours after download and evicts the least recently accessed entries above 512 MB. It stores payloads in OPFS with an IndexedDB fallback. The calendar and Settings identify unavailable optional streams, skipped drivers and missing audio on a saved pack.
- `/stint/api/live/v1/stream?circuit=monza` requires an exact Origin match. A WebSocket sends the token and last sequence ID in its first message. A POST stream uses the Authorization and Last-Event-ID headers. Do not log message bodies or authentication headers. The Worker keeps a 60-second reconnect history and coalesces blocked clients' pending poses by driver.
- WebSocket binary messages carry a 16-byte little-endian header (Float64 sequence, Uint32 driver number, Uint32 lap), a 64-byte wire-v1 pose and a 28-byte telemetry record. SSE transports the same bytes as base64. JSON conveys grid and event snapshots followed by changes. The browser gates events against the replay clock, including when rewinding.
- A 401 indicates rejected credentials. A 403 indicates an origin or authorization failure. A 409 indicates no matching active session. For 503, verify the Worker binding, asset prefix, survey checksums and provider connectivity. Never log a user's token when troubleshooting.
