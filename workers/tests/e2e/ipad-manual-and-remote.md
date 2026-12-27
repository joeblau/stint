# Physical iPad Safari verification

Use a dedicated iPad on the same private network as the Mac serving the [production build](../../../tools/bench/README.md). The benchmark needs a certificate trusted by Safari whose subject alternative name covers the Mac LAN address. Keep keys outside this repository. Use a fresh Safari profile and clear site data for this test origin only. Disable Low Power Mode and record thermal state, refresh rate and display scaling.

```sh
STINT_LAN_IP=192.168.1.42 \
STINT_TLS_CERT=/private/path/lan.pem \
STINT_TLS_KEY=/private/path/lan-key.pem \
bun run web:bench:ipad
```

Replace the address and paths above. The command prints a unique HTTPS URL. It proxies only viewer reads to the local production server, accepts one matching report and then stops. Use `STINT_LAN_PORT` if the interface is occupied. Apply 20 Mbps and 50 ms RTT with an external network conditioner for cold-load comparison. Open the printed URL on iPad, tap **Start 300 s benchmark with audio** after Chase loads, and keep Safari foregrounded through the ten venue switches. A successful upload produces JSON and Markdown under `build/bench/`. Use Safari Web Inspector through the Mac Develop menu to collect browser and GPU errors. Record allocations and leaked handles in Instruments. Capture a second uninstrumented run for pacing.

## Functional pass

1. In portrait and landscape verify safe-area padding, a readable compact schedule, full standings access, focus rings with hardware keyboard, and VoiceOver names on settings, transport and timing controls.
2. Select a car, enable Follow and pinch with two fingers. Verify immediate manual control, retained driver, unchanged paused time, pinch zoom and a clean map-to-Chase transition. Return to map during a pending scene load.
3. Exercise all five lenses, Free orbit, full circuit film, Reduce Motion and orientation changes. Check for any road, wall or car clipping.
4. Unlock sound with a touch. Exercise radio ducking and recovery after a headphone route change. Pause and background the page. Confirm silence and no time jump on return.
5. Save a preview. Verify a Safari audio request with a byte range returns 206 and the correct Content-Range in the Network inspector. Go offline, reopen the saved replay, then check repair and removal.
6. Repeat an interrupted download and an import from Files. Check dashboard totals and the Clear All confirmation.

## Pass log

| Date | Build and data revision | iPad model and iPadOS | Safari and backend | Network profile | Functional result | Report and trace | Reviewer |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Pending | — | — | — | — | Untested on physical hardware | — | — |

A desktop WebKit run or simulated gesture does not certify a physical iPad.
