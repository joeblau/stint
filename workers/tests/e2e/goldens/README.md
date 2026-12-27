# Browser reference frames

Captured from the local production build `c-Sbm5M7QJjfc-gCa8jdw` on Mac15,8, macOS 27.2.1, Playwright 1.66.1 with Chromium 161.0.8219.4. Both projects use a 1280 × 720 CSS viewport at DPR 1 and a paused chase camera. WebGPU requests photoreal lighting. The WebGL2 fallback requests high quality. The HUD is hidden for pixel comparisons only. The test retains browser error, selected driver, clock, field, FOV and camera clearance assertions.

Both Miami frames were refreshed from production build `4xvUzofABPTTCaFbfrFFs` after the interpolation and texture-streaming updates. Miami is sampled between 10 Hz pose keys. The reviewed images retain the same chase view, driver, track geometry and heavy rain. The Monza, Monaco, Spa and Las Vegas WebGPU frames were reviewed and refreshed in build `wkOuyLoBU5Vx6l0LOTVC5` after the placeholder samplers were corrected. Asphalt and windows now repeat as intended across the road and façades. The comparison thresholds are unchanged.

| Capture | Driver | Session seconds | Replay revision prefix | Venue revision prefix | Review focus |
| --- | --- | ---: | --- | --- | --- |
| Monza start | LEC | 0 | 71fd6fb30ccee3ec | 1ec66ad1ea1e3bf6 | First recorded positions, asphalt contact and grandstands |
| Monaco tunnel | ALB | 53.4 | e2381b901bc51bbb | 3e903fa33ae43e45 | Curve and tunnel roof under heavy rain |
| Spa Eau Rouge | LEC | 18.7 | 9cabb99a6607c7d2 | 5f95c0363c9bf417 | Downhill approach and climb toward Raidillon |
| Yas Marina pit underpass | LEC | 3501 | 1178007dcaed777f | 58fad932a739569e | Lower deck beneath the track |
| Wet Miami | ANT | 45.125 | 92601a083d81410b | a13e7a7326b8d9c1 | Wet road, tyre spray and rear light |
| Las Vegas at night | VER | 71.25 | bf2d158e255a2397 | fee5a5c2f34892cb | Floodlights, fencing and illuminated buildings |

The historical Monza pack starts with cars in line and two cars in the pit lane. This baseline retains the recorded coordinates. It cannot certify the separate two-wide grid alignment requirement. The test adds a 294 ms start-light event to this pack in memory for the five-lamp HUD assertion. The replay revision prefix above identifies the source before that change. The camera is already close to the gantry and the image does not establish all lens positions.

These PNGs capture the browser implementation for future regression checks. They do not independently establish native image parity or physical-device release readiness. See the [review procedure](../README.md) before changing them.
