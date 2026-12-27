# Browser reference frames

Captured from local production builds `AtmbdgdfTezC74J38_bVz` (open circuits) and `rb9ioL0DeSIIN3aUxmx3S` (Monaco and Yas Marina) on Mac15,8, macOS 27.2.1, Playwright 1.66.1 with Chromium 161.0.8219.4. Both projects use a 1280 × 720 CSS viewport at DPR 1 and a paused chase camera. WebGPU requests photoreal lighting. The WebGL2 fallback requests high quality. The HUD is hidden for pixel comparisons only. The test retains browser error, selected driver, clock, field, FOV and camera clearance assertions.

The twelve frames were reviewed after the physical lighting update. The Monaco chase frame checks tyre luminance under the roof. The Miami heavy-rain frame checks highlight clipping on the wet road. The Yas Marina pit exit uses its recessed ceiling fixtures. The image comparison thresholds are unchanged.

| Capture | Driver | Session seconds | Replay revision prefix | Venue revision prefix | Review focus |
| --- | --- | ---: | --- | --- | --- |
| Monza start | LEC | 0 | 71fd6fb30ccee3ec | 1d16708b9944f1b0 | First recorded positions, asphalt contact and grandstands |
| Monaco tunnel | ALB | 53.4 | e2381b901bc51bbb | 39b675b737bd3870 | Curve and tunnel roof under heavy rain |
| Spa Eau Rouge | LEC | 18.7 | 9cabb99a6607c7d2 | 5892e1756d175513 | Downhill approach and climb toward Raidillon |
| Yas Marina pit underpass | LEC | 3501 | 1178007dcaed777f | 78f0b8b6f845404b | Lower deck beneath the track |
| Wet Miami | ANT | 45.125 | 92601a083d81410b | ac0425e481478c37 | Wet road, tyre spray and rear light |
| Las Vegas at night | VER | 71.25 | bf2d158e255a2397 | 56b1f0fbe6468012 | Floodlights, fencing and illuminated buildings |

The historical Monza pack starts with cars in line and two cars in the pit lane. This baseline retains the recorded coordinates. It cannot certify the separate two-wide grid alignment requirement. The test adds a 294 ms start-light event to this pack in memory for the five-lamp HUD assertion. The replay revision prefix above identifies the source before that change. The camera is already close to the gantry and the image does not establish all lens positions.

These PNGs capture the browser implementation for future regression checks. They do not independently establish native image parity or physical-device release readiness. See the [review procedure](../README.md) before changing them.
